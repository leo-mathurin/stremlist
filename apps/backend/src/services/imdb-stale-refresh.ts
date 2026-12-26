import type { SourceId } from "@stremlist/shared/providers";
import PQueue from "p-queue";
import { scheduleBackgroundTask } from "../lib/background";
import { isProviderEnabled } from "../providers/kill-switch";
import { readQueue, withReadPriority } from "../providers/read-priority";
import type { ProviderAdapter } from "../providers/types";
import { SourceUnavailableError } from "../providers/types";

/**
 * Maximum age of an expired public IMDb (`ls`/`ur`) copy that may still be
 * served as a fallback when IMDb visibility validation is uncertain.
 */
export const IMDB_STALE_FALLBACK_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Maximum age of a synchronized public IMDb (`ls`/`ur`) R2 generation eligible
 * for bounded stale-while-revalidate after confirmed public access.
 */
export const IMDB_STALE_REVALIDATE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** Maximum concurrent full IMDb background refreshes per instance. */
export const IMDB_BACKGROUND_REFRESH_CONCURRENCY = 2;

/** Maximum distinct IMDb refreshes queued in the background per instance. */
export const IMDB_BACKGROUND_REFRESH_MAX_PENDING = 16;

/**
 * How long a visit waits for the visibility check when its saved copy may be
 * served without the answer. A later visit starts its own check instead of
 * joining one this old.
 */
export const IMDB_VISIBILITY_WAIT_MS = 2_500;

const VALIDATION_TIMEOUT_MS = 15_000;

export type PublicImdbValidation =
  | { status: "public" }
  | { status: "revoked"; reason: "private" | "not_found" }
  | { status: "unavailable"; error: unknown };

export interface BackgroundRefreshTarget {
  cacheKey: string;
  sourceRef: string;
  run: (signal: AbortSignal) => Promise<void>;
  onRevoked?: (reason: "private" | "not_found") => Promise<void>;
}

interface ScheduledRefresh {
  started: boolean;
  queueController: AbortController;
  runController: AbortController;
}

const inFlightValidations = new Map<
  string,
  { check: Promise<PublicImdbValidation>; startedAt: number }
>();
const scheduled = new Map<string, ScheduledRefresh>();
let queue = new PQueue({ concurrency: IMDB_BACKGROUND_REFRESH_CONCURRENCY });

/** True only for public IMDb lists (`ls…`) and watchlists (`ur…`) when enabled. */
export function isPublicImdbStaleRefreshSource(source: SourceId) {
  return (
    source.provider === "imdb" &&
    /^(?:ls|ur)\d+$/u.test(source.sourceRef) &&
    isProviderEnabled("imdb")
  );
}

/**
 * True when a cached generation is expired (`>= freshnessMs`) yet within the
 * bounded stale-while-revalidate window (`<= IMDB_STALE_REVALIDATE_MAX_AGE_MS`).
 * Explicitly excludes `cachedAt === 0` (`markCachedListStale`).
 */
export function isWithinImdbStaleWindow(
  cachedAtMs: number,
  freshnessMs: number,
  now = Date.now(),
) {
  if (!Number.isFinite(cachedAtMs) || cachedAtMs <= 0) return false;
  const age = now - cachedAtMs;
  return age >= freshnessMs && age <= IMDB_STALE_REVALIDATE_MAX_AGE_MS;
}

/**
 * Revalidate that a public IMDb list/watchlist is still publicly accessible,
 * coalesced per source for concurrent callers.
 */
export function revalidatePublicImdbSource(
  adapter: ProviderAdapter,
  sourceRef: string,
) {
  const existing = inFlightValidations.get(sourceRef);
  if (existing && Date.now() - existing.startedAt < IMDB_VISIBILITY_WAIT_MS) {
    return existing.check;
  }

  const pending = (async () => {
    try {
      const validation = await withReadPriority(
        "interactive",
        () => adapter.validateSource(sourceRef, { connection: null }),
        readQueue(
          { maxWaitMs: VALIDATION_TIMEOUT_MS },
          AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
        ),
      );
      if (validation.ok)
        return { status: "public" } satisfies PublicImdbValidation;
      if (
        validation.reason === "private" ||
        validation.reason === "not_found"
      ) {
        return {
          status: "revoked",
          reason: validation.reason,
        } satisfies PublicImdbValidation;
      }
      return {
        status: "unavailable",
        error: new SourceUnavailableError(
          validation.reason,
          `IMDb ${sourceRef} is ${validation.reason}`,
        ),
      } satisfies PublicImdbValidation;
    } catch (error) {
      if (
        error instanceof SourceUnavailableError &&
        (error.reason === "private" || error.reason === "not_found")
      ) {
        return {
          status: "revoked",
          reason: error.reason,
        } satisfies PublicImdbValidation;
      }
      return { status: "unavailable", error } satisfies PublicImdbValidation;
    }
  })().finally(() => {
    if (inFlightValidations.get(sourceRef)?.check === pending) {
      inFlightValidations.delete(sourceRef);
    }
  });

  inFlightValidations.set(sourceRef, {
    check: pending,
    startedAt: Date.now(),
  });
  return pending;
}

/**
 * Schedule a bounded IMDb background refresh via `p-queue`, coalesced per
 * `cacheKey` and cancellable on cache deletion.
 */
export function scheduleImdbBackgroundRefresh(target: BackgroundRefreshTarget) {
  if (scheduled.has(target.cacheKey)) return true;
  if (queue.size >= IMDB_BACKGROUND_REFRESH_MAX_PENDING) return false;

  const entry: ScheduledRefresh = {
    started: false,
    queueController: new AbortController(),
    runController: new AbortController(),
  };
  scheduled.set(target.cacheKey, entry);

  const done = queue
    .add(
      async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (entry.runController.signal.aborted) return;
        entry.started = true;
        try {
          await target.run(entry.runController.signal);
        } catch (error) {
          if (entry.runController.signal.aborted) return;
          if (
            error instanceof SourceUnavailableError &&
            (error.reason === "private" || error.reason === "not_found")
          ) {
            await target.onRevoked?.(error.reason);
          } else {
            console.warn(
              `Refreshing IMDb list ${target.cacheKey} (${target.sourceRef}) in the background failed:`,
              error instanceof Error ? error.message : error,
            );
          }
        }
      },
      { signal: entry.queueController.signal },
    )
    .catch(() => undefined)
    .finally(() => {
      if (scheduled.get(target.cacheKey) === entry) {
        scheduled.delete(target.cacheKey);
      }
    });

  scheduleBackgroundTask(() => done);
  return true;
}

/** Cancel any queued or active IMDb background refresh for `cacheKey`. */
export function cancelImdbBackgroundRefresh(cacheKey: string) {
  const entry = scheduled.get(cacheKey);
  if (!entry) return;
  scheduled.delete(cacheKey);
  entry.runController.abort();
  if (!entry.started) entry.queueController.abort();
}

/** Clear in-memory validation and background refresh state between tests. */
export function resetImdbStaleRefreshState() {
  inFlightValidations.clear();
  for (const entry of scheduled.values()) {
    entry.runController.abort();
    entry.queueController.abort();
  }
  scheduled.clear();
  queue.clear();
  queue = new PQueue({ concurrency: IMDB_BACKGROUND_REFRESH_CONCURRENCY });
}
