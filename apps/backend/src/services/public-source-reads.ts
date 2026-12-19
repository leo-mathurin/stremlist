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
const reads = new LruCache<string, Promise<CatalogSnapshot>>({
  maxEntries: 2048,
  maxWeight: 64 * 1024 * 1024,
  ttlMs: Infinity,
});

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

function publicSnapshot(
  adapter: ProviderAdapter,
  ref: string,
  forceRefresh: boolean,
) {
  const key = `${adapter.id}:${ref}`;
  if (!forceRefresh) {
    const cached = reads.get(key);
    if (cached) return cached;
  }
  const ttlMs = adapter.freshnessFor?.(ref) ?? adapter.freshnessMs;
  const pending = adapter
    .fetchSource(ref, { connection: null, forceRefresh })
    .then((snapshot) => ({ ...snapshot, fetchedAt: Date.now() }));
  reads.set(key, pending);
  void pending.then(
    (snapshot) => {
      if (reads.get(key) !== pending) return;
      if (snapshot.interrupted || snapshot.entries.length === 0)
        reads.delete(key);
      else
        reads.set(key, pending, {
          ttlMs,
          weight: JSON.stringify(snapshot.entries).length,
        });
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
    snapshot = await publicSnapshot(adapter, ref, ctx.forceRefresh === true);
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
  const key = `imdb:${ref}`;
  const current = reads.get(key);
  if (current && !refusals.has(current)) reads.delete(key);
}

/** Clear per-instance public reads when the test Provider data is reset. */
export function clearPublicSourceReads() {
  reads.clear();
}
