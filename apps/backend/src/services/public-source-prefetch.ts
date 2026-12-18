import type { TitleType } from "@stremlist/shared/constants";
import { scheduleBackgroundTask } from "../lib/background";
import { LruCache } from "../lib/lru";
import type { SourceEntry } from "../providers/types";
import {
  ReversePageUnsupportedError,
  SourceUnavailableError,
} from "../providers/types";
import { CATALOG_PAGE_SIZE } from "./catalog-pages";

export const PREFETCH_PAGE_SIZE = CATALOG_PAGE_SIZE;
export const MAX_CONCURRENT_PREFETCHES = 2;
export const MAX_QUEUED_PREFETCHES = 4;
export const MAX_PREFETCHES_PER_SOURCE = 1;
export const PREFETCH_FAILURE_COOLDOWN_MS = 30_000;
export const MAX_PREFETCH_CACHE_WEIGHT = 48 * 1024 * 1024;
export const MAX_PREFETCH_CACHE_ENTRIES = 1536;

function createPrefetchPool() {
  const waiting: (() => void)[] = [];
  return {
    active: 0,
    waiting,
    pendingKeys: new Set<string>(),
    pendingBySource: new Map<string, number>(),
    failedCooldown: new LruCache<string, true>({
      maxEntries: 512,
      ttlMs: PREFETCH_FAILURE_COOLDOWN_MS,
    }),
    aborted: false,
  };
}

let state = createPrefetchPool();

export interface NextPagePrefetchJob {
  sourceKey: string;
  directionKey: string;
  nextKey: string;
  canRun(): boolean;
  isOriginFresh(): boolean;
  runFetch(): Promise<unknown>;
  onRevoked(): Promise<void> | void;
}

/** Whether a loaded IMDb prefix still lacks items for the next Stremio page. */
export function needsNextPagePrefetch(
  entries: SourceEntry[],
  type: TitleType | undefined,
  limit: number | undefined,
) {
  if (!type || typeof limit !== "number" || limit <= PREFETCH_PAGE_SIZE) {
    return false;
  }
  const nextTarget = limit + PREFETCH_PAGE_SIZE;
  let matching = 0;
  for (const entry of entries) {
    if (entry.meta?.type === type) {
      matching++;
      if (matching >= nextTarget) return false;
    }
  }
  return true;
}

/**
 * Schedule at most one background provider batch for the next Stremio page,
 * bounded by global concurrency, queue depth, per-source concurrency and
 * failure cooldown.
 */
export function scheduleNextPagePrefetch(job: NextPagePrefetchJob) {
  const pool = state;
  const { sourceKey, directionKey, nextKey } = job;
  if (pool.pendingKeys.has(nextKey)) return false;
  if (
    (pool.pendingBySource.get(directionKey) ?? 0) >= MAX_PREFETCHES_PER_SOURCE
  ) {
    return false;
  }
  if (
    pool.failedCooldown.has(nextKey) ||
    pool.failedCooldown.has(directionKey) ||
    pool.failedCooldown.has(sourceKey)
  ) {
    return false;
  }
  if (
    pool.pendingKeys.size >=
    MAX_CONCURRENT_PREFETCHES + MAX_QUEUED_PREFETCHES
  ) {
    return false;
  }
  if (!job.canRun()) return false;

  pool.pendingKeys.add(nextKey);
  pool.pendingBySource.set(
    directionKey,
    (pool.pendingBySource.get(directionKey) ?? 0) + 1,
  );

  scheduleBackgroundTask(async () => {
    let acquired = false;
    try {
      if (pool.aborted || !job.canRun()) return;
      if (pool.active < MAX_CONCURRENT_PREFETCHES) {
        pool.active++;
        acquired = true;
      } else {
        await new Promise<void>((resolve) => {
          pool.waiting.push(resolve);
        });
        if (pool.aborted) return;
        acquired = true;
      }
      if (pool.aborted || !job.canRun()) return;
      try {
        await job.runFetch();
      } catch (error) {
        if (pool.aborted || !job.isOriginFresh()) return;
        if (
          error instanceof SourceUnavailableError &&
          (error.reason === "private" || error.reason === "not_found")
        ) {
          pool.failedCooldown.set(sourceKey, true);
          await job.onRevoked();
        } else if (error instanceof ReversePageUnsupportedError) {
          pool.failedCooldown.set(directionKey, true);
        } else {
          pool.failedCooldown.set(nextKey, true);
        }
      }
    } finally {
      pool.pendingKeys.delete(nextKey);
      const remaining = (pool.pendingBySource.get(directionKey) ?? 1) - 1;
      if (remaining <= 0) pool.pendingBySource.delete(directionKey);
      else pool.pendingBySource.set(directionKey, remaining);
      if (acquired && !pool.aborted) {
        const next = pool.waiting.shift();
        if (next) next();
        else pool.active--;
      }
    }
  });

  return true;
}

/** Forget failure cooldowns for a source after an explicit revalidation. */
export function clearPrefetchCooldown(sourceKey: string) {
  state.failedCooldown.delete(sourceKey);
  state.failedCooldown.delete(`${sourceKey}:asc`);
  state.failedCooldown.delete(`${sourceKey}:desc`);
}

/** Reset speculative prefetch state when test caches are cleared. */
export function resetPrefetchState() {
  const previous = state;
  previous.aborted = true;
  state = createPrefetchPool();
  const waiters = previous.waiting.splice(0);
  for (const wake of waiters) wake();
}
