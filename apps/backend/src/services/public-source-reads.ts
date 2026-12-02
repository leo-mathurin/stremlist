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

const reads = new LruCache<string, Promise<CatalogSnapshot>>({
  maxEntries: 2048,
  maxWeight: 64 * 1024 * 1024,
});

function canReadPublicly(
  adapter: ProviderAdapter,
  ref: string,
  ctx: ProviderContext,
) {
  if (adapter.id !== "trakt") {
    return (
      adapter.id === "imdb" ||
      adapter.id === "senscritique" ||
      adapter.id === "justwatch"
    );
  }
  const source = parseTraktRef(ref);
  if (!source || isPersonal(source)) return false;
  return !(
    "user" in source &&
    source.user &&
    source.user === ctx.connection?.username?.toLowerCase()
  );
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
        reads.set(key, pending, { ttlMs });
      } else reads.delete(key);
    },
  );
  return pending;
}

function connectionMayGrantAccess(ref: string, error: unknown) {
  const source = parseTraktRef(ref);
  if (!source || !("user" in source || source.kind === "shared_list"))
    return false;
  if (error instanceof HttpError) return error.status === 403;
  return (
    error instanceof SourceUnavailableError &&
    (error.reason === "private" ||
      error.reason === "not_found" ||
      error.reason === "premium_only")
  );
}

/** Share only anonymous Provider responses. A Connection may still open a private Trakt list. */
export async function readCatalogSource(
  adapter: ProviderAdapter,
  ref: string,
  ctx: ProviderContext,
) {
  if (!canReadPublicly(adapter, ref, ctx)) return adapter.fetchSource(ref, ctx);
  try {
    return await publicSnapshot(adapter, ref, ctx.forceRefresh === true);
  } catch (error) {
    if (
      adapter.id !== "trakt" ||
      !ctx.connection ||
      !connectionMayGrantAccess(ref, error)
    )
      throw error;
    return adapter.fetchSource(ref, ctx);
  }
}

/** Clear per-instance public reads when the test Provider data is reset. */
export function clearPublicSourceReads() {
  reads.clear();
}
