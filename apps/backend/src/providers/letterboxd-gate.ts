import { z } from "zod";
import { scheduleBackgroundTask } from "../lib/background";
import { sendHeartbeat } from "../lib/heartbeat";
import { supabase } from "../lib/supabase";
import type { LetterboxdRequestDetails } from "./letterboxd-request-log";
import {
  letterboxdRecordArgs,
  recordLetterboxdRequest,
} from "./letterboxd-request-log";
import { currentReadPriority, currentReadQueue } from "./read-priority";
import { SourceBusyError, SourceUnavailableError } from "./types";

const GATE = "production";
const RECHECK_AFTER_MS = 1_000;
const REPORT_EVERY_MS = 10_000;

function letterboxdTargetRate() {
  const value = Number(process.env.LETTERBOXD_MAX_RPS);
  return Number.isFinite(value) && value > 0 ? value : 10;
}

/** How a Letterboxd request ended, as the gate counts it. */
export type LetterboxdOutcome = "ok" | "rate_limited" | "blocked" | "failed";

/**
 * Letterboxd is busy: the read would wait longer than its caller allows, or a
 * slowdown after a 429 is in progress. `waitMs` estimates when the rest of
 * the read is sent; `ticket` keeps its place in the queue.
 */
export class LetterboxdBusyError extends SourceBusyError {
  constructor(
    waitMs: number,
    place: { retryMs?: number | null; ticket?: string | null } = {},
  ) {
    super(waitMs, place, "Letterboxd is busy");
    this.name = "LetterboxdBusyError";
  }
}

const RATE_LIMIT_PAUSE_MS = 60_000;

/**
 * Letterboxd answered 429: the gate pauses every send, so the read waits for
 * the end of the pause, in its place in the queue.
 */
export function letterboxdRateLimited(retryAfterMs: number) {
  return new LetterboxdBusyError(Math.max(retryAfterMs, RATE_LIMIT_PAUSE_MS), {
    ticket: currentReadQueue().ticket,
  });
}

const takeSchema = z.object({
  status: z.enum(["granted", "queued", "paused", "halted"]),
  wait_ms: z.number(),
  retry_ms: z.number().optional(),
  probe: z.boolean(),
  ticket: z.string().nullable(),
});
const reportSchema = z.object({
  halted: z.boolean(),
  halt_reason: z.enum(["blocked", "rate_limited"]).nullable(),
  recovered: z.boolean(),
  slow: z.boolean(),
});
const statusSchema = z.object({
  halted: z.boolean(),
  halt_reason: z.enum(["blocked", "rate_limited"]).nullable(),
  probe_due: z.boolean(),
  paused_ms: z.number(),
  rate: z.number(),
  slow_ms: z.number(),
});

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const halted = () =>
  new SourceUnavailableError(
    "disabled",
    "Letterboxd is temporarily unavailable",
  );
const unreadable = () =>
  new SourceUnavailableError(
    "unavailable",
    "Letterboxd is temporarily unavailable",
  );

async function heartbeat(failure: string | null) {
  const url = process.env.BETTERSTACK_HEARTBEAT_URL_LETTERBOXD?.trim();
  if (!url) return;
  await sendHeartbeat(url, failure ? [failure] : [], "Letterboxd gate");
}

async function letterboxdGateStatus() {
  const { data, error } = await supabase.rpc("letterboxd_gate_status", {
    p_target: letterboxdTargetRate(),
    p_gate: GATE,
  });
  if (error) throw unreadable();
  return statusSchema.parse(data);
}

/**
 * A halted gate permits one recovery probe when due. An unavailable status
 * does not hide cached pages. A live read still needs a grant from Postgres.
 */
export async function letterboxdReadStatus() {
  const status = await letterboxdGateStatus().catch(() => null);
  if (!status) return null;
  return { ...status, refusesReads: status.halted && !status.probe_due };
}

export async function assertLetterboxdNotHalted() {
  if ((await letterboxdReadStatus())?.refusesReads) throw halted();
}

async function report(
  target: number,
  outcome: LetterboxdOutcome,
  retryAfterMs: number,
  probe: boolean,
  record?: ReturnType<typeof letterboxdRecordArgs>,
) {
  const args = {
    p_target: target,
    p_outcome: outcome,
    p_retry_after_ms: Math.min(Math.round(retryAfterMs), 2_147_483_647),
    p_probe: probe,
    p_gate: GATE,
  };
  let { data, error } = record
    ? await supabase.rpc("letterboxd_report_and_record", { ...args, ...record })
    : await supabase.rpc("letterboxd_report", args);
  if (record && error?.code === "PGRST202") {
    ({ data, error } = await supabase.rpc("letterboxd_report", args));
    if (!error) {
      const { error: logError } = await supabase.rpc(
        "letterboxd_record",
        record,
      );
      if (logError) {
        console.error("Logging a Letterboxd request failed:", logError.message);
      }
    }
  }
  if (error) {
    console.error("Recording a Letterboxd request failed:", error.message);
    return;
  }
  const edges = reportSchema.parse(data);
  if (edges.halted)
    await heartbeat(
      edges.halt_reason === "blocked"
        ? "Letterboxd halted: it refused 3 requests within 10 minutes (403 or a challenge)"
        : "Letterboxd halted: it kept answering 429 at the lowest rate",
    );
  if (edges.recovered) await heartbeat(null);
  if (edges.slow)
    await heartbeat(
      "Letterboxd has run below half of LETTERBOXD_MAX_RPS for 30 minutes after 429 responses. Lower LETTERBOXD_MAX_RPS.",
    );
}

/** How a request takes its turn in the queue. */
export interface PermitOptions {
  /**
   * The first page of a read: it goes before the later pages of other
   * reads, so every List shows something soon.
   */
  first?: boolean;
  /** Estimated time for the rest of the read after this request. */
  restMs?: number;
}

const firstPages = new Set<() => void>();
const laterPages = new Set<() => void>();
let nextSlot = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function releaseSlot() {
  timer = undefined;
  const resume =
    firstPages.values().next().value ?? laterPages.values().next().value;
  if (!resume) return;
  const interval = Math.ceil(1000 / letterboxdTargetRate());
  nextSlot = Date.now() + interval;
  resume();
  if (firstPages.size || laterPages.size)
    timer = setTimeout(releaseSlot, interval);
}

function paceRefresh(
  lane: "first" | "later" | "background",
  queue: ReturnType<typeof currentReadQueue>,
  restMs: number,
  target: number,
) {
  const signal = queue.refreshSignal;
  if (!signal) return;
  signal.throwIfAborted();
  if (queue.ticket) return;
  const now = Date.now();
  const interval = Math.ceil(1000 / target);
  if (!timer && now >= nextSlot) {
    nextSlot = now + interval;
    return;
  }
  const waiting = lane === "first" ? firstPages : laterPages;
  const ahead = firstPages.size + (lane === "first" ? 0 : laterPages.size);
  const wait = Math.max(0, nextSlot - now) + ahead * interval;
  const left = queue.deadline - now;
  const busy = () => new LetterboxdBusyError(wait + restMs);
  if (lane === "background" || wait > left) throw busy();
  const notify = queue.onQueued;
  if (wait >= RECHECK_AFTER_MS) notify?.(wait + restMs);
  return new Promise<void>((resolve, reject) => {
    const progress =
      notify && wait > REPORT_EVERY_MS
        ? setInterval(
            () => notify(Math.max(0, now + wait - Date.now()) + restMs),
            REPORT_EVERY_MS,
          )
        : undefined;
    const leave = () => {
      clearInterval(progress);
      clearTimeout(expire);
      signal.removeEventListener("abort", cancel);
      waiting.delete(resume);
      if (!firstPages.size && !laterPages.size) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const cancel = () => {
      leave();
      reject(signal.reason ?? busy());
    };
    const resume = () => {
      leave();
      if (Date.now() > queue.deadline) reject(busy());
      else resolve();
    };
    const expire = setTimeout(cancel, left + 1);
    signal.addEventListener("abort", cancel, { once: true });
    waiting.add(resume);
    timer ??= setTimeout(releaseSlot, Math.max(0, nextSlot - now));
  });
}

/**
 * Send one Letterboxd request through the shared gate. An interactive read
 * waits its turn in the queue, within the deadline of its read (10 s for a
 * read without a queue policy), and keeps its place across requests. A
 * background read only takes a free slot. Its outcome is recorded after it
 * returns.
 */
export async function withLetterboxdPermit<T>(
  read: () => Promise<{
    value: T;
    result: LetterboxdOutcome;
    retryAfterMs?: number;
    /** What the request saw, for the request log. */
    details?: LetterboxdRequestDetails;
  }>,
  { first = false, restMs = 0 }: PermitOptions = {},
) {
  const priority = currentReadPriority();
  const queue = currentReadQueue();
  const target = letterboxdTargetRate();
  const lane =
    priority === "background" ? "background" : first ? "first" : "later";
  const signal = queue.refreshSignal ?? queue.cancelSignal;
  const askedAt = Date.now();
  const waiting = paceRefresh(lane, queue, restMs, target);
  if (waiting) await waiting;
  let slot: z.infer<typeof takeSchema>;
  for (;;) {
    signal?.throwIfAborted();
    const { data, error } = await supabase.rpc("letterboxd_take_turn", {
      p_target: target,
      p_priority: lane,
      p_ticket: queue.ticket,
      p_gate: GATE,
    });
    if (error) throw unreadable();
    slot = takeSchema.parse(data);
    if (lane !== "background") queue.ticket = slot.ticket;
    if (slot.status === "halted") throw halted();
    if (slot.status === "granted") break;
    const waitMs = slot.wait_ms + restMs;
    const place = { retryMs: slot.retry_ms ?? null, ticket: queue.ticket };
    if (lane === "background") throw new LetterboxdBusyError(waitMs, place);
    const left = queue.deadline - Date.now();
    if (
      slot.wait_ms > left ||
      (queue.answerAtMs !== null && slot.wait_ms >= queue.answerAtMs)
    )
      throw new LetterboxdBusyError(waitMs, place);
    const waitingSince = Date.now();
    const until = waitingSince + Math.min(slot.retry_ms ?? slot.wait_ms, left);
    for (let rest = until - waitingSince; rest > 0; rest = until - Date.now()) {
      queue.onQueued?.(waitMs - (Date.now() - waitingSince));
      await sleep(Math.min(rest, REPORT_EVERY_MS));
    }
  }
  if (slot.wait_ms > 0) {
    await sleep(slot.wait_ms);
    if (slot.wait_ms > RECHECK_AFTER_MS) {
      const status = await letterboxdGateStatus();
      if (status.halted) throw halted();
      if (status.paused_ms > 0) throw new LetterboxdBusyError(status.paused_ms);
    }
  }
  const waitMs = Date.now() - askedAt;
  signal?.throwIfAborted();
  let result: LetterboxdOutcome = "failed";
  let retryAfterMs = 0;
  let details: LetterboxdRequestDetails | undefined;
  const sentAt = performance.now();
  try {
    const response = await read();
    result = response.result;
    retryAfterMs = response.retryAfterMs ?? 0;
    details = response.details;
    return response.value;
  } finally {
    const durationMs = performance.now() - sentAt;
    scheduleBackgroundTask(async () => {
      const { probe } = slot;
      const outcome = { outcome: result, durationMs, waitMs, priority, probe };
      const record =
        result === "ok" && !probe && details && !details.pendingExcerpt
          ? letterboxdRecordArgs(details, outcome)
          : undefined;
      await report(target, result, retryAfterMs, probe, record);
      if (details && !record) await recordLetterboxdRequest(details, outcome);
    });
  }
}
