import { limitConcurrency } from "../lib/concurrency";
import { scheduleBackgroundTask } from "../lib/background";
import { hasImdbSortCapacity } from "./imdb-sorted-page";
import { FIRST_CATALOG_PAGE_SIZE, IMDB_LIST_PAGE_SIZE } from "./imdb-scraper";
import { LruCache } from "../lib/lru";
import { CATALOG_PAGE_SIZE } from "./catalog-pages";
import { HttpError } from "../providers/http";
import { isProviderEnabled } from "../providers/kill-switch";
import {
  currentReadPriority,
  readQueue,
  withReadPriority,
} from "../providers/read-priority";
import { isPersonal, parseTraktRef } from "../providers/trakt/sources";
import type {
  ProviderAdapter,
  ProviderContext,
  SourceEntry,
  SourceSnapshot,
  SourcePage,
} from "../providers/types";
import {
  ReversePageUnsupportedError,
  SourceUnavailableError,
} from "../providers/types";
import {
  clearPrefetchCooldown,
  MAX_PREFETCH_CACHE_ENTRIES,
  MAX_PREFETCH_CACHE_WEIGHT,
  needsNextPagePrefetch,
  resetPrefetchState,
  scheduleNextPagePrefetch,
} from "./public-source-prefetch";

type CatalogSnapshot = SourceSnapshot & { fetchedAt?: number };

const refusals = new WeakSet<Promise<CatalogSnapshot>>();
const settledReads = new WeakSet<Promise<CatalogSnapshot>>();
const revokedWarms = new WeakSet<Promise<CatalogSnapshot>>();
const backgroundWarms = new WeakSet<Promise<CatalogSnapshot>>();
const reads = new LruCache<string, Promise<CatalogSnapshot>>({
  maxEntries: 2048,
  maxWeight: 64 * 1024 * 1024,
});

export const MAX_CONCURRENT_RESOLVE_WARMS = 3;
export const MAX_QUEUED_RESOLVE_WARMS = 7;
const RESOLVE_WARM_FAILURE_COOLDOWN_MS = 30_000;

function createWarmPool() {
  return {
    run: limitConcurrency(MAX_CONCURRENT_RESOLVE_WARMS),
    pendingRefs: new Set<string>(),
    failedCooldown: new LruCache<string, true>({
      maxEntries: 512,
      ttlMs: RESOLVE_WARM_FAILURE_COOLDOWN_MS,
    }),
  };
}

let warmPool = createWarmPool();

const anonymousProviders = ["imdb", "senscritique", "justwatch"];
const IMDB_PUBLIC_LIST_REF = /^(?:ur|ls)\d+$/u;

const singlePageHints = new LruCache<string, boolean>({
  maxEntries: 2048,
  ttlMs: 60 * 60_000,
});

export function rememberImdbSize(ref: string, count: number) {
  if (!IMDB_PUBLIC_LIST_REF.test(ref)) return;
  if (count > 0) singlePageHints.set(ref, count <= FIRST_CATALOG_PAGE_SIZE);
  else singlePageHints.delete(ref);
}

function isImdbPrivateError(error: unknown) {
  return error instanceof SourceUnavailableError && error.reason === "private";
}

function isImdbRevokedError(error: unknown) {
  return (
    error instanceof SourceUnavailableError &&
    (error.reason === "private" || error.reason === "not_found")
  );
}

function evictFirstPages(sourceKey: string) {
  reads.delete(`${sourceKey}:first`);
  reads.delete(`${sourceKey}:last`);
}

export function sourceAccess(
  provider: ProviderAdapter["id"],
  ref: string,
  username?: string | null,
) {
  if (provider !== "trakt")
    return anonymousProviders.includes(provider) ? "public" : "direct";
  const source = parseTraktRef(ref);
  if (!source || isPersonal(source)) return "direct";
  if ("user" in source)
    return source.user === username?.toLowerCase() ? "direct" : "optional";
  return source.kind === "shared_list" ? "optional" : "public";
}

function snapshotKey(
  adapterId: ProviderAdapter["id"],
  ref: string,
  page?: SourcePage,
  startedAt?: number,
) {
  const full = `${adapterId}:${ref}`;
  if (!page) return full;
  if (page.index === 0) return page.reverse ? `${full}:last` : `${full}:first`;
  return JSON.stringify([full, startedAt, page]);
}

function publicSnapshot(
  adapter: ProviderAdapter,
  ref: string,
  forceRefresh: boolean,
  page?: SourcePage,
  startedAt?: number,
) {
  const full = `${adapter.id}:${ref}`;
  const key = snapshotKey(adapter.id, ref, page, startedAt);
  if (forceRefresh) {
    evictFirstPages(full);
    clearPrefetchCooldown(full);
    if (adapter.id === "imdb") warmPool.failedCooldown.delete(ref);
  }
  if (!forceRefresh) {
    const cached = reads.get(key);
    if (cached) return cached;
  }
  const ttlMs = adapter.freshnessFor?.(ref) ?? adapter.freshnessMs;
  const isFirstForwardPage =
    adapter.id === "imdb" && page?.index === 0 && !page.reverse;
  const pending = adapter
    .fetchSource(ref, { connection: null, forceRefresh, page })
    .then((snapshot) => {
      if (revokedWarms.has(pending)) {
        throw new SourceUnavailableError("private", "IMDb access was revoked.");
      }
      return { ...snapshot, fetchedAt: Date.now() };
    });
  reads.set(key, pending);
  void pending.then(
    (snapshot) => {
      if (reads.get(key) !== pending) return;
      settledReads.add(pending);
      if (snapshot.interrupted || snapshot.entries.length === 0)
        reads.delete(key);
      else {
        const weight = JSON.stringify(snapshot.entries).length;
        reads.set(key, pending, { ttlMs, weight });
        if (
          isFirstForwardPage &&
          snapshot.complete &&
          !snapshot.nextPage &&
          !reads.has(full)
        ) {
          reads.set(full, pending, { ttlMs, weight });
        }
      }
    },
    (error: unknown) => {
      if (reads.get(key) !== pending) return;
      if (adapter.id === "imdb" && isImdbPrivateError(error)) {
        refusals.add(pending);
        settledReads.add(pending);
        reads.set(key, pending, { ttlMs });
      } else reads.delete(key);
    },
  );
  return pending;
}

function maybePrefetchNextPage(
  adapter: ProviderAdapter,
  ref: string,
  ctx: ProviderContext,
  entries: SourceEntry[],
  nextPage: SourcePage,
  startedAt: number | undefined,
  firstKey: string,
  firstPromise: Promise<CatalogSnapshot>,
  onPrefetchRevoked?: () => Promise<void>,
) {
  if (
    ctx.connection ||
    ctx.forceRefresh ||
    currentReadPriority() !== "interactive" ||
    !ctx.prefix ||
    !needsNextPagePrefetch(entries, ctx.prefix.type, ctx.prefix.limit)
  ) {
    return;
  }
  const sourceKey = `${adapter.id}:${ref}`;
  const directionKey = `${sourceKey}:${ctx.prefix.reverse ? "desc" : "asc"}`;
  const nextKey = snapshotKey(adapter.id, ref, nextPage, startedAt);
  const isOriginFresh = () => reads.get(firstKey) === firstPromise;
  const canRun = () =>
    isProviderEnabled(adapter.id) &&
    !reads.has(sourceKey) &&
    !reads.has(nextKey) &&
    reads.weight < MAX_PREFETCH_CACHE_WEIGHT &&
    reads.size < MAX_PREFETCH_CACHE_ENTRIES &&
    isOriginFresh();

  scheduleNextPagePrefetch({
    sourceKey,
    directionKey,
    nextKey,
    canRun,
    isOriginFresh,
    runFetch: () =>
      withReadPriority(
        "background",
        () => publicSnapshot(adapter, ref, false, nextPage, startedAt),
        readQueue({ maxWaitMs: 0 }),
      ),
    onRevoked: () => {
      if (!isOriginFresh()) return;
      evictFirstPages(sourceKey);
      return onPrefetchRevoked?.();
    },
  });
}

function accessDenied(error: unknown) {
  if (error instanceof HttpError) return error.status === 403;
  return (
    error instanceof SourceUnavailableError &&
    (error.reason === "private" ||
      error.reason === "not_found" ||
      error.reason === "premium_only")
  );
}

/**
 * Share only anonymous Provider responses. A Connection may still open a
 * private Trakt list, or give the whole of a list that Trakt cuts for
 * anonymous reads (`visitorCapped`).
 */
export async function readCatalogSource(
  adapter: ProviderAdapter,
  ref: string,
  ctx: ProviderContext,
  onPrefetchRevoked?: () => Promise<void>,
) {
  const access = sourceAccess(adapter.id, ref, ctx.connection?.username);
  if (access === "direct") return adapter.fetchSource(ref, ctx);
  if (
    adapter.id === "imdb" &&
    ctx.prefix &&
    !ctx.forceRefresh &&
    /^(?:ur|ls)\d+$/u.test(ref) &&
    !hasPublicImdbSnapshot(ref)
  ) {
    const reverse = ctx.prefix.reverse;
    const firstPage: SourcePage = {
      ...(reverse ? { reverse } : {}),
      after: null,
      offset: 0,
      index: 0,
    };
    const firstKey = snapshotKey(adapter.id, ref, firstPage);
    try {
      const firstPromise = publicSnapshot(adapter, ref, false, firstPage);
      const first = await firstPromise;
      if (!first.nextPage && !reverse) return first;
      const entries = [...first.entries];
      let page = first;
      while (page.nextPage) {
        while (entries.length >= ctx.prefix.minimum) {
          if (await ctx.prefix.accept(entries, first.nextPage?.total)) {
            maybePrefetchNextPage(
              adapter,
              ref,
              ctx,
              entries,
              page.nextPage,
              first.fetchedAt,
              firstKey,
              firstPromise,
              onPrefetchRevoked,
            );
            return { entries, complete: false };
          }
        }
        page = await publicSnapshot(
          adapter,
          ref,
          false,
          page.nextPage,
          first.fetchedAt,
        );
        entries.push(...page.entries);
      }
      if (reverse) entries.reverse();
      return { entries, complete: page.complete, fetchedAt: first.fetchedAt };
    } catch (error) {
      if (!(error instanceof ReversePageUnsupportedError)) throw error;
      return publicSnapshot(adapter, ref, false);
    }
  }
  const pending = publicSnapshot(adapter, ref, ctx.forceRefresh === true);
  let snapshot: CatalogSnapshot;
  try {
    snapshot = await pending;
  } catch (error) {
    if (backgroundWarms.has(pending) && !isImdbRevokedError(error)) {
      snapshot = await publicSnapshot(adapter, ref, false);
    } else if (access === "optional" && ctx.connection && accessDenied(error)) {
      return adapter.fetchSource(ref, ctx);
    } else {
      throw error;
    }
  }
  if (
    ctx.prefix?.limit === CATALOG_PAGE_SIZE &&
    snapshot.complete &&
    snapshot.entries.length > FIRST_CATALOG_PAGE_SIZE &&
    backgroundWarms.has(pending)
  ) {
    const entries = ctx.prefix.reverse
      ? snapshot.entries.toReversed()
      : snapshot.entries;
    if (await ctx.prefix.accept(entries, entries.length)) {
      return { entries, complete: false };
    }
  }
  if (snapshot.visitorCapped && access === "optional" && ctx.connection)
    return adapter.fetchSource(ref, ctx);
  return snapshot;
}

/** The identity also invalidates a preview when the source is forgotten. */
export function imdbLinkWarm(ref: string) {
  const snapshot = reads.get("imdb:" + ref);
  return snapshot && backgroundWarms.has(snapshot) ? snapshot : undefined;
}

function hasPublicImdbSnapshot(ref: string) {
  const cached = reads.get(`imdb:${ref}`);
  return cached !== undefined && settledReads.has(cached);
}

function promoteCompleteImdbSnapshot(
  adapter: ProviderAdapter,
  ref: string,
  firstKey: string,
  firstPromise: Promise<CatalogSnapshot>,
  snapshot: CatalogSnapshot,
) {
  if (
    !snapshot.complete ||
    snapshot.interrupted ||
    snapshot.visitorCapped ||
    snapshot.nextPage ||
    snapshot.entries.length === 0
  ) {
    return false;
  }
  const fullKey = `${adapter.id}:${ref}`;
  if (reads.has(fullKey) || reads.get(firstKey) !== firstPromise) return false;
  const ttlMs = adapter.freshnessFor?.(ref) ?? adapter.freshnessMs;
  const remainingTtlMs =
    snapshot.fetchedAt !== undefined
      ? ttlMs - (Date.now() - snapshot.fetchedAt)
      : ttlMs;
  if (remainingTtlMs <= 0) return false;
  const fullPromise = Promise.resolve(snapshot);
  settledReads.add(fullPromise);
  reads.set(fullKey, fullPromise, {
    ttlMs: remainingTtlMs,
    weight: JSON.stringify(snapshot.entries).length,
  });
  return true;
}

async function tryCompleteSmallImdbSnapshot(
  adapter: ProviderAdapter,
  ref: string,
) {
  const fullKey = `${adapter.id}:${ref}`;
  const firstPage: SourcePage = { after: null, offset: 0, index: 0 };
  const firstKey = snapshotKey(adapter.id, ref, firstPage);
  if (!reads.has(firstKey)) {
    const singlePage = singlePageHints.get(ref);
    if (
      singlePage === false ||
      (singlePage === undefined && hasImdbSortCapacity(ref))
    )
      return false;
  }
  const firstPromise = publicSnapshot(adapter, ref, false, firstPage);
  const first = await firstPromise;

  const { nextPage } = first;
  if (!nextPage) {
    return (
      reads.has(fullKey) ||
      promoteCompleteImdbSnapshot(adapter, ref, firstKey, firstPromise, first)
    );
  }

  singlePageHints.set(ref, false);
  const remaining =
    nextPage.total !== undefined ? nextPage.total - nextPage.offset : undefined;
  if (
    !first.interrupted &&
    !first.visitorCapped &&
    nextPage.offset > 0 &&
    first.entries.length <= nextPage.offset &&
    remaining !== undefined &&
    remaining > 0 &&
    remaining <= IMDB_LIST_PAGE_SIZE &&
    !reads.has(fullKey) &&
    reads.get(firstKey) === firstPromise
  ) {
    let second: CatalogSnapshot;
    try {
      second = await publicSnapshot(
        adapter,
        ref,
        false,
        nextPage,
        first.fetchedAt,
      );
    } catch (error) {
      if (isImdbRevokedError(error) && reads.get(firstKey) === firstPromise) {
        evictFirstPages(fullKey);
      }
      throw error;
    }
    if (
      !second.nextPage &&
      second.complete &&
      !second.interrupted &&
      !second.visitorCapped &&
      second.entries.length > 0 &&
      second.entries.length <= remaining
    ) {
      const combined: CatalogSnapshot = {
        entries: [...first.entries, ...second.entries],
        complete: true,
        fetchedAt: first.fetchedAt,
      };
      return promoteCompleteImdbSnapshot(
        adapter,
        ref,
        firstKey,
        firstPromise,
        combined,
      );
    }
  }

  return false;
}

/** A preview or save can finish before the first page. Reuse its complete
 * snapshot as soon as it is ready, without waiting for a second IMDb read.
 * Reuse the first page in source order for small lists. For unknown sizes,
 * prefer that page when other sorts already need all short IMDb slots. */
export async function beforeImdbSnapshot<T>(
  ref: string,
  page: () => Promise<T>,
  adapter?: ProviderAdapter,
) {
  const fullKey = `imdb:${ref}`;
  let pending = reads.get(fullKey);
  if (!pending && adapter?.id === "imdb" && IMDB_PUBLIC_LIST_REF.test(ref)) {
    if (!isProviderEnabled("imdb")) return null;
    if (await tryCompleteSmallImdbSnapshot(adapter, ref)) return null;
    pending = reads.get(fullKey);
  }
  const runPage = async () => {
    try {
      return await page();
    } catch (error) {
      if (isImdbRevokedError(error)) evictFirstPages(fullKey);
      throw error;
    }
  };
  if (!pending) return runPage();
  if (settledReads.has(pending)) return null;
  const controller = new AbortController();
  const pagePromise = withReadPriority(
    "interactive",
    runPage,
    readQueue({ maxWaitMs: 0 }, controller.signal),
  );
  void pagePromise.catch(() => undefined);
  const snapshotOutcome = pending.then(
    () => null,
    (error: unknown) => {
      if (isImdbRevokedError(error)) throw error;
      return pagePromise;
    },
  );
  void snapshotOutcome.catch(() => undefined);
  try {
    return await Promise.race([snapshotOutcome, pagePromise]);
  } finally {
    controller.abort();
  }
}

/**
 * Start a bounded background read of a validated public IMDb list or watchlist
 * before save, so preview and save prewarm reuse the same complete snapshot.
 */
export function warmPublicImdbSource(adapter: ProviderAdapter, ref: string) {
  if (adapter.id !== "imdb" || !IMDB_PUBLIC_LIST_REF.test(ref)) return false;
  const pool = warmPool;
  const fullKey = `imdb:${ref}`;
  const canRun = () =>
    pool === warmPool &&
    isProviderEnabled("imdb") &&
    !reads.has(fullKey) &&
    !pool.failedCooldown.has(ref) &&
    reads.weight < MAX_PREFETCH_CACHE_WEIGHT &&
    reads.size < MAX_PREFETCH_CACHE_ENTRIES &&
    hasImdbSortCapacity(ref);

  if (pool.pendingRefs.has(ref)) return false;
  if (
    pool.pendingRefs.size >=
    MAX_CONCURRENT_RESOLVE_WARMS + MAX_QUEUED_RESOLVE_WARMS
  ) {
    return false;
  }
  if (!canRun()) return false;

  pool.pendingRefs.add(ref);
  scheduleBackgroundTask(async () => {
    try {
      await pool.run(async () => {
        if (!canRun()) return;
        const pending = withReadPriority(
          "background",
          () => publicSnapshot(adapter, ref, false),
          readQueue({ maxWaitMs: 0 }),
        );
        backgroundWarms.add(pending);
        await pending;
      });
    } catch (error) {
      if (pool !== warmPool) return;
      pool.failedCooldown.set(ref, true);
      if (isImdbRevokedError(error)) evictFirstPages(fullKey);
    } finally {
      pool.pendingRefs.delete(ref);
    }
  });

  return true;
}

/** A confirmed refusal invalidates successful snapshots in both directions. */
export function forgetPublicImdbSource(ref: string) {
  singlePageHints.delete(ref);
  warmPool.failedCooldown.set(ref, true);
  const full = "imdb:" + ref;
  for (const key of [full, full + ":first", full + ":last"]) {
    const current = reads.get(key);
    if (current && !refusals.has(current)) {
      if (backgroundWarms.has(current)) revokedWarms.add(current);
      reads.delete(key);
    }
  }
  clearPrefetchCooldown(full);
}

/** Clear per-instance public reads when the test Provider data is reset. */
export function clearPublicSourceReads() {
  reads.clear();
  singlePageHints.clear();
  warmPool = createWarmPool();
  resetPrefetchState();
}
