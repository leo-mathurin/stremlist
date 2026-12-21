import { z } from "zod";
import { sendHeartbeat } from "../../lib/heartbeat";
import { supabase, supabaseError } from "../../lib/supabase";
import type { ReadStats } from "./reads";
import { processReads } from "./reads";
import type { SweepStats } from "./sweep";
import { processSweep } from "./sweep";
import type { WriteStats } from "./writes";
import {
  isTransientWatchError,
  processSimklWrites,
  processWrites,
  SIMKL_BACKLOG_ALERT_SECONDS,
} from "./writes";

const READ_BUDGET_MS = 35_000;
const RUN_BUDGET_MS = 50_000;
const WRITE_BUDGET_MS = 40_000;

const preflightSchema = z.object({
  reads_due: z.boolean(),
  writes_due: z.boolean(),
  simkl_writes_due: z.boolean(),
  simkl_backlog_seconds: z.number(),
});

async function watchCronPreflight() {
  const { data, error, status } = await supabase.rpc("watch_cron_preflight");
  if (error) throw supabaseError(error, status);
  return preflightSchema.parse(data);
}

function emptyReadStats() {
  return {
    claimed: 0,
    read: 0,
    failed: 0,
    expiredSessions: 0,
    detected: 0,
    maxLagMs: 0,
  } satisfies ReadStats;
}

function emptyWriteStats() {
  return {
    sent: 0,
    failed: 0,
    needsRenewal: 0,
    gaveUp: 0,
    resets: 0,
    rateLimited: false,
  } satisfies WriteStats;
}

export interface CronReport {
  ok: boolean;
  ms: number;
  reads?: ReadStats;
  sweep?: SweepStats;
  writes?: WriteStats;
  simkl?: WriteStats;
  simklBacklogSeconds?: number;
  errors: string[];
  resets: string[];
}

function message(error: unknown) {
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

async function heartbeat(report: CronReport) {
  const url = process.env.BETTERSTACK_HEARTBEAT_URL_WATCH?.trim();
  if (!url) return;
  const backlog = report.simklBacklogSeconds ?? 0;
  const problems = [...report.errors];
  const { reads, writes, simkl } = report;
  const failedReads = reads ? reads.failed - reads.expiredSessions : 0;
  if (reads && failedReads >= 10 && failedReads > reads.read) {
    problems.push(`${failedReads} of ${reads.claimed} Stremio reads failed`);
  }
  const sent = (writes?.sent ?? 0) + (simkl?.sent ?? 0);
  const failed =
    (writes ? writes.failed - writes.needsRenewal : 0) +
    (simkl ? simkl.failed - simkl.needsRenewal : 0);
  if (failed >= 5 && failed > sent) {
    problems.push(`${failed} Destination writes failed, ${sent} sent`);
  }
  if (backlog > SIMKL_BACKLOG_ALERT_SECONDS) {
    problems.push(
      `The oldest Simkl write waits ${Math.round(backlog / 60)} min`,
    );
  }
  const writeResets = (writes?.resets ?? 0) + (simkl?.resets ?? 0);
  if (problems.length === 0 && (report.resets.length > 0 || writeResets > 0))
    return;
  problems.push(...report.resets);
  await sendHeartbeat(url, problems, "Watch tracking");
}

export async function runWatchCron() {
  const started = Date.now();
  const report: CronReport = { ok: true, ms: 0, errors: [], resets: [] };
  const step = async <T>(name: string, task: () => Promise<T>) => {
    try {
      return await task();
    } catch (error) {
      (isTransientWatchError(error) ? report.resets : report.errors).push(
        `${name}: ${message(error)}`,
      );
      console.error(`Watch tracking ${name} failed:`, message(error));
      return undefined;
    }
  };
  const preflight = await step("preflight", watchCronPreflight);
  if (preflight) report.simklBacklogSeconds = preflight.simkl_backlog_seconds;
  const readsDue = preflight?.reads_due ?? true;
  const writesDue = preflight?.writes_due ?? true;
  const simklWritesDue = preflight?.simkl_writes_due ?? true;
  await Promise.all([
    (async () => {
      const [reads, writes] = await Promise.all([
        readsDue
          ? step("reads", () => processReads(started + READ_BUDGET_MS))
          : emptyReadStats(),
        writesDue
          ? step("writes", () => processWrites(started + WRITE_BUDGET_MS))
          : emptyWriteStats(),
      ]);
      report.reads = reads;
      report.writes = writes;

      if (
        reads &&
        reads.detected > 0 &&
        Date.now() < started + WRITE_BUDGET_MS
      ) {
        const fresh = await step("fresh writes", () =>
          processWrites(started + WRITE_BUDGET_MS),
        );
        if (fresh)
          report.writes = {
            sent: (writes?.sent ?? 0) + fresh.sent,
            failed: (writes?.failed ?? 0) + fresh.failed,
            needsRenewal: (writes?.needsRenewal ?? 0) + fresh.needsRenewal,
            gaveUp: (writes?.gaveUp ?? 0) + fresh.gaveUp,
            resets: (writes?.resets ?? 0) + fresh.resets,
            rateLimited: (writes?.rateLimited ?? false) || fresh.rateLimited,
          };
      }
      report.sweep = await step("sweep", () =>
        processSweep(started + RUN_BUDGET_MS),
      );
    })(),
    (async () => {
      report.simkl = simklWritesDue
        ? await step("simkl writes", () =>
            processSimklWrites(
              started + RUN_BUDGET_MS,
              report.simklBacklogSeconds ?? 0,
            ),
          )
        : emptyWriteStats();
    })(),
  ]);
  report.ok = report.errors.length === 0 && report.resets.length === 0;
  report.ms = Date.now() - started;
  await heartbeat(report);
  return report;
}
