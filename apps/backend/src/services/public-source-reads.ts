import { LruCache } from "../lib/lru";
import { HttpError } from "../providers/http";
import { isPersonal, parseTraktRef } from "../providers/trakt/sources";
import type {
  ProviderAdapter,
  ProviderContext,
  SourceSnapshot,
} from "../providers/types";
import { SourceUnavailableError } from "../providers/types";

type CatalogSnapshot = SourceSnapshot & { fetchedAt?: number };

const refusals = new WeakSet<Promise<CatalogSnapshot>>();
const activeReads = new Set<string>();
const reads = new LruCache<string, Promise<CatalogSnapshot>>({
  maxEntries: 2048,
  maxWeight: 64 * 1024 * 1024,
  ttlMs: Infinity,
});

/** True while an anonymous Provider read for this source is actively in flight. */
export function isPublicReadInFlight(
  adapterId: ProviderAdapter["id"],
  ref: string,
  firstPage?: { reverse: boolean },
) {
  const full = `${adapterId}:${ref}`;
  return (
    activeReads.has(full) ||
    (firstPage !== undefined &&
      activeReads.has(snapshotKey(adapterId, ref, firstPage)))
  );
}

const anonymousProviders = ["imdb", "senscritique", "justwatch"];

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
  firstPage?: { reverse: boolean },
) {
  const full = `${adapterId}:${ref}`;
  if (!firstPage) return full;
  return firstPage.reverse ? `${full}:last` : `${full}:first`;
}

function publicSnapshot(
  adapter: ProviderAdapter,
  ref: string,
  forceRefresh: boolean,
  firstPage?: { reverse: boolean },
) {
  const full = `${adapter.id}:${ref}`;
  const key = snapshotKey(adapter.id, ref, firstPage);
  if (forceRefresh) {
    reads.delete(`${full}:first`);
    reads.delete(`${full}:last`);
  }
  if (!forceRefresh) {
    const cachedFull = reads.get(full);
    if (cachedFull) return cachedFull;
    if (firstPage) {
      const cachedPage = reads.get(key);
      if (cachedPage) return cachedPage;
    }
  }
  const ttlMs = adapter.freshnessFor?.(ref) ?? adapter.freshnessMs;
  activeReads.add(key);
  const pending = adapter
    .fetchSource(ref, {
      connection: null,
      forceRefresh,
      ...(firstPage ? { firstPage } : {}),
    })
    .then((snapshot) => ({ ...snapshot, fetchedAt: Date.now() }))
    .finally(() => {
      activeReads.delete(key);
    });
  reads.set(key, pending);
  void pending.then(
    (snapshot) => {
      if (reads.get(key) !== pending) return;
      if (snapshot.interrupted || snapshot.entries.length === 0)
        reads.delete(key);
      else {
        const weight = Math.max(1, snapshot.entries.length * 1_200);
        reads.set(key, pending, { ttlMs, weight });
        if (
          firstPage &&
          snapshot.complete &&
          !snapshot.hasMore &&
          !reads.has(full)
        ) {
          reads.set(full, pending, { ttlMs, weight });
        }
      }
    },
    (error: unknown) => {
      if (reads.get(key) !== pending) return;
      if (
        adapter.id === "imdb" &&
        error instanceof SourceUnavailableError &&
        error.reason === "private"
      ) {
        refusals.add(pending);
        reads.set(key, pending, { ttlMs });
        if (firstPage && !reads.has(full)) reads.set(full, pending, { ttlMs });
      } else reads.delete(key);
    },
  );
  return pending;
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
) {
  const access = sourceAccess(adapter.id, ref, ctx.connection?.username);
  if (access === "direct") return adapter.fetchSource(ref, ctx);
  let snapshot: CatalogSnapshot;
  try {
    snapshot = await publicSnapshot(
      adapter,
      ref,
      ctx.forceRefresh === true,
      ctx.firstPage,
    );
  } catch (error) {
    if (access !== "optional" || !ctx.connection || !accessDenied(error))
      throw error;
    return adapter.fetchSource(ref, ctx);
  }
  if (snapshot.visitorCapped && access === "optional" && ctx.connection)
    return adapter.fetchSource(ref, ctx);
  return snapshot;
}

/** A confirmed refusal invalidates any cached snapshot for this IMDb source. */
export function forgetPublicImdbSource(ref: string) {
  const full = `imdb:${ref}`;
  for (const key of [full, `${full}:first`, `${full}:last`]) {
    const current = reads.get(key);
    if (current && !refusals.has(current)) reads.delete(key);
  }
}

/** Clear per-instance public reads when the test Provider data is reset. */
export function clearPublicSourceReads() {
  reads.clear();
  activeReads.clear();
}
