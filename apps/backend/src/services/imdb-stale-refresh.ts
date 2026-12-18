import type { SourceId } from "@stremlist/shared/providers";
import { scheduleBackgroundTask } from "../lib/background";
import { isProviderEnabled } from "../providers/kill-switch";
import type { ProviderAdapter } from "../providers/types";
import { SourceUnavailableError } from "../providers/types";
import { yieldToEventLoop } from "./sorted-pages";

/**
 * Maximum age of a synchronized public IMDb (`ls`/`ur`) R2 generation eligible
 * for bounded stale-while-revalidate. Matches `GENERATION_MAX_REUSE_AGE_MS`
 * while keeping multi-day stale caches on the synchronous refresh path.
 */
export const IMDB_STALE_REVALIDATE_MAX_AGE_MS = 24 * 60 * 60_000;

/** Maximum concurrent full IMDb background refreshes per instance. */
export const IMDB_BACKGROUND_REFRESH_CONCURRENCY = 2;

/** Maximum distinct IMDb sources queued for background refresh per instance. */
export const IMDB_BACKGROUND_REFRESH_MAX_PENDING = 16;

type PublicImdbValidation =
  | { status: "public" }
  | { status: "revoked"; reason: "private" | "not_found" }
  | { status: "unavailable"; error: unknown };

export interface BackgroundRefreshTarget {
  cacheKey: string;
  sourceRef: string;
  run: (signal: AbortSignal) => Promise<void>;
  onRevoked?: (reason: "private" | "not_found") => Promise<void>;
}

interface SourceRefreshJob {
  sourceRef: string;
  targets: Map<string, BackgroundRefreshTarget>;
  targetControllers: Map<string, AbortController>;
  seenTargets: Set<string>;
  done: Promise<void>;
  finish: () => void;
}

const inFlightValidations = new Map<string, Promise<PublicImdbValidation>>();
const pendingJobs = new Map<string, SourceRefreshJob>();
const activeJobs = new Map<string, SourceRefreshJob>();
let activeCount = 0;
let drainScheduled = false;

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
 * Revalidates that a public IMDb list/watchlist is still publicly accessible
 * using the lightweight `validateSource` query, coalesced per source for
 * concurrent callers.
 *
 * `validateImdbList` / `validateImdbWatchlist` only return `private` or
 * `not_found` for explicit IMDb denials or confirmed deletions; transient
 * HTTP/GraphQL/transport/payload failures throw and map to `unavailable`
 * without triggering a fallback page fetch.
 */
export function revalidatePublicImdbSource(
  adapter: ProviderAdapter,
  sourceRef: string,
) {
  const existing = inFlightValidations.get(sourceRef);
  if (existing) return existing;

  const pending = (async () => {
    try {
      const validation = await adapter.validateSource(sourceRef, {
        connection: null,
      });
      if (validation.ok) {
        return { status: "public" } satisfies PublicImdbValidation;
      }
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
    if (inFlightValidations.get(sourceRef) === pending) {
      inFlightValidations.delete(sourceRef);
    }
  });

  inFlightValidations.set(sourceRef, pending);
  return pending;
}

function scheduleDrain() {
  if (drainScheduled) return;
  drainScheduled = true;
  void yieldToEventLoop().then(() => {
    drainScheduled = false;
    drainJobs();
  });
}

function drainJobs() {
  while (
    activeCount < IMDB_BACKGROUND_REFRESH_CONCURRENCY &&
    pendingJobs.size > 0
  ) {
    const nextRef = pendingJobs.keys().next().value;
    if (!nextRef) break;
    const job = pendingJobs.get(nextRef);
    pendingJobs.delete(nextRef);
    if (!job || job.targets.size === 0) {
      job?.finish();
      continue;
    }
    activeCount += 1;
    activeJobs.set(job.sourceRef, job);
    void runJob(job);
  }
}

async function runJob(job: SourceRefreshJob) {
  try {
    while (job.targets.size > 0) {
      const next = job.targets.entries().next().value;
      if (!next) break;
      const [cacheKey, target] = next;
      job.targets.delete(cacheKey);
      const controller = job.targetControllers.get(cacheKey);
      if (!controller || controller.signal.aborted) {
        job.targetControllers.delete(cacheKey);
        continue;
      }

      try {
        await target.run(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) {
          if (
            error instanceof SourceUnavailableError &&
            (error.reason === "private" || error.reason === "not_found")
          ) {
            const reason = error.reason;
            await target.onRevoked?.(reason);
            const remaining = [...job.targets.entries()];
            job.targets.clear();
            for (const [otherKey, otherTarget] of remaining) {
              const otherController = job.targetControllers.get(otherKey);
              job.targetControllers.delete(otherKey);
              if (otherController && !otherController.signal.aborted) {
                await otherTarget.onRevoked?.(reason);
              }
            }
          } else {
            console.warn(
              `Refreshing IMDb list ${cacheKey} (${job.sourceRef}) in the background failed:`,
              error instanceof Error ? error.message : error,
            );
          }
        }
      } finally {
        job.targetControllers.delete(cacheKey);
      }
    }
  } finally {
    if (activeJobs.get(job.sourceRef) === job) {
      activeJobs.delete(job.sourceRef);
    }
    activeCount -= 1;
    job.finish();
    if (pendingJobs.size > 0) {
      scheduleDrain();
    }
  }
}

/**
 * Schedules a full IMDb background refresh coalesced per `sourceRef` and
 * strictly bounded by concurrency and queue depth. Yields to the event loop
 * before starting so interactive responses flush first. Never touches the
 * Letterboxd queue.
 */
export function scheduleImdbBackgroundRefresh(target: BackgroundRefreshTarget) {
  const existing =
    activeJobs.get(target.sourceRef) ?? pendingJobs.get(target.sourceRef);
  if (existing) {
    if (!existing.seenTargets.has(target.cacheKey)) {
      existing.seenTargets.add(target.cacheKey);
      existing.targets.set(target.cacheKey, target);
      existing.targetControllers.set(target.cacheKey, new AbortController());
    }
    return true;
  }

  if (pendingJobs.size >= IMDB_BACKGROUND_REFRESH_MAX_PENDING) {
    return false;
  }

  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  const job: SourceRefreshJob = {
    sourceRef: target.sourceRef,
    targets: new Map([[target.cacheKey, target]]),
    targetControllers: new Map([[target.cacheKey, new AbortController()]]),
    seenTargets: new Set([target.cacheKey]),
    done,
    finish,
  };
  pendingJobs.set(target.sourceRef, job);
  scheduleDrain();
  scheduleBackgroundTask(() => done);
  return true;
}

/**
 * Cancels any queued or active IMDb background refresh for `cacheKey` (for
 * example when the list is deleted), preventing a write-after-delete.
 */
export function cancelImdbBackgroundRefresh(cacheKey: string) {
  for (const job of activeJobs.values()) {
    job.targets.delete(cacheKey);
    const controller = job.targetControllers.get(cacheKey);
    if (controller) {
      controller.abort();
      job.targetControllers.delete(cacheKey);
    }
  }
  for (const [sourceRef, job] of pendingJobs.entries()) {
    job.targets.delete(cacheKey);
    const controller = job.targetControllers.get(cacheKey);
    if (controller) {
      controller.abort();
      job.targetControllers.delete(cacheKey);
    }
    if (job.targets.size === 0) {
      pendingJobs.delete(sourceRef);
      job.finish();
    }
  }
}

/** Clears in-memory validation and background refresh state between tests. */
export function resetImdbStaleRefreshState() {
  inFlightValidations.clear();
  for (const job of pendingJobs.values()) {
    for (const controller of job.targetControllers.values()) {
      controller.abort();
    }
    job.targets.clear();
    job.targetControllers.clear();
    job.finish();
  }
  pendingJobs.clear();
  for (const job of activeJobs.values()) {
    for (const controller of job.targetControllers.values()) {
      controller.abort();
    }
    job.targets.clear();
    job.targetControllers.clear();
  }
}
