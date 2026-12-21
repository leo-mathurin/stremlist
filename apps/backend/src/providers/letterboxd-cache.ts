import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  readJsonVersion,
  writeJson,
  isPreconditionFailed,
} from "../lib/r2-json";
import { SHARED_LIST_FRESHNESS_MS } from "./freshness";
import { LetterboxdBusyError } from "./letterboxd-gate";
import { letterboxdSnapshotSchema } from "./letterboxd-page";
import { currentReadPriority, currentReadQueue } from "./read-priority";
import { SourceUnavailableError } from "./types";

const cacheSchema = z.object({
  fetchedAt: z.number(),
  leaseId: z.string().nullable(),
  leaseUntil: z.number(),
  snapshot: letterboxdSnapshotSchema.nullable(),
  sourceGone: z.boolean().optional(),
});
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const unavailable = () =>
  new SourceUnavailableError(
    "unavailable",
    "Letterboxd is temporarily unavailable",
  );

export const LETTERBOXD_FRESHNESS_MS = SHARED_LIST_FRESHNESS_MS;

async function readState<T>(key: string, schema: z.ZodType<T>, initial: T) {
  const stored = await readJsonVersion(key);
  if (stored && !stored.etag) throw unavailable();
  return {
    value: stored ? schema.parse(stored.value) : initial,
    etag: stored?.etag ?? null,
  };
}

const LEASE_WAIT_MS = 16_000;

/**
 * Anonymous snapshots can be shared by Accounts. The lease prevents duplicate
 * pagination. A read waits for a page that another read holds, as long as
 * its own queue deadline allows (at least 10 s), then counts as busy.
 */
export async function letterboxdSnapshot(
  key: string,
  read: () => Promise<z.infer<typeof letterboxdSnapshotSchema>>,
  {
    forceRefresh = false,
    legacyKey,
  }: { forceRefresh?: boolean; legacyKey?: string } = {},
) {
  const requestedAt = Date.now();
  const id = randomUUID();
  const deadline = Math.max(
    requestedAt + LEASE_WAIT_MS,
    currentReadPriority() === "interactive" ? currentReadQueue().deadline : 0,
  );
  let state: Awaited<ReturnType<typeof load>>;
  async function load() {
    return readState(key, cacheSchema, {
      fetchedAt: 0,
      leaseId: null,
      leaseUntil: 0,
      snapshot: null,
    });
  }
  for (;;) {
    state = await load();
    if (
      legacyKey &&
      !forceRefresh &&
      !state.value.snapshot &&
      !state.value.sourceGone
    ) {
      const previous = await readJsonVersion(legacyKey).catch(() => null);
      const legacy = cacheSchema.safeParse(previous?.value);
      if (
        legacy.success &&
        legacy.data.snapshot &&
        Date.now() - legacy.data.fetchedAt < LETTERBOXD_FRESHNESS_MS
      )
        return legacy.data.snapshot;
    }
    if (
      state.value.snapshot &&
      Date.now() - state.value.fetchedAt < LETTERBOXD_FRESHNESS_MS &&
      (!forceRefresh || state.value.fetchedAt >= requestedAt)
    )
      return state.value.snapshot;
    if (state.value.leaseUntil > Date.now()) {
      if (state.value.snapshot && !forceRefresh) return state.value.snapshot;
      if (currentReadPriority() === "background" || Date.now() >= deadline)
        throw new LetterboxdBusyError(LEASE_WAIT_MS);
      await sleep(Date.now() - requestedAt < LEASE_WAIT_MS ? 500 : 2000);
      continue;
    }
    try {
      await writeJson(
        key,
        { ...state.value, leaseId: id, leaseUntil: Date.now() + 10 * 60_000 },
        { etag: state.etag },
      );
      state = await load();
      if (state.value.leaseId !== id) throw unavailable();
      break;
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
    }
  }
  try {
    const snapshot = letterboxdSnapshotSchema.parse(await read());
    await writeJson(
      key,
      { fetchedAt: Date.now(), leaseId: null, leaseUntil: 0, snapshot },
      { etag: state.etag },
    );
    return snapshot;
  } catch (error) {
    const gone =
      error instanceof SourceUnavailableError &&
      (error.reason === "not_found" || error.reason === "private");
    try {
      await writeJson(
        key,
        {
          ...state.value,
          snapshot: gone ? null : state.value.snapshot,
          ...(gone ? { sourceGone: true } : {}),
          leaseId: null,
          leaseUntil: 0,
        },
        { etag: state.etag },
      );
    } catch {}
    throw error;
  }
}
