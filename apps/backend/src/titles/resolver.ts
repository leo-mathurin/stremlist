import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import { LruCache } from "../lib/lru";
import { supabase } from "../lib/supabase";
import { isProviderEnabled } from "../providers/kill-switch";
import type {
  ProviderAdapter,
  ResolutionKey,
  SourceEntry,
} from "../providers/types";

const UNRESOLVED_RETRY_MS = 24 * 60 * 60_000;
const MAX_STRATEGY_ENTRIES_PER_REFRESH = 300;
const CACHE_QUERY_CHUNK = 200;
const STRATEGY_CHUNK = 50;
const MEMORY_CACHE_MAX_ENTRIES = 50_000;
/** Time a catalog request may spend in strategies before serving what it has. */
export const DEFAULT_RESOLVE_BUDGET_MS = 10_000;

interface ResolveOptions {
  /** Stop starting new chunks after this long; the rest waits for a refresh. */
  budgetMs: number;
}

interface ResolvedEntry {
  imdbId: string;
  entry: SourceEntry;
}

interface ResolutionResult {
  resolved: ResolvedEntry[];
  unresolvedEntries: SourceEntry[];
  deferred: number;
}

interface CacheRow {
  namespace: string;
  external_id: string;
  imdb_id: string | null;
  retry_after: string | null;
}

const memoryCache = new LruCache<string, CacheRow>({
  maxEntries: MEMORY_CACHE_MAX_ENTRIES,
});

function cacheKey(key: ResolutionKey) {
  return `${key.namespace}\u0000${key.externalId}`;
}

function rememberRow(row: CacheRow, now = Date.now()) {
  const key = cacheKey({
    namespace: row.namespace,
    externalId: row.external_id,
  });
  if (row.imdb_id) {
    memoryCache.set(key, row);
    return;
  }
  if (row.retry_after) {
    const remainingMs = Date.parse(row.retry_after) - now;
    if (remainingMs > 0) {
      memoryCache.set(key, row, { ttlMs: remainingMs });
      return;
    }
  }
  memoryCache.delete(key);
}

/** For tests: forget cached `title_id_map` rows in memory. */
export function forgetResolverMemory() {
  memoryCache.clear();
}

async function readCache(keys: ResolutionKey[]) {
  const rows = new Map<string, CacheRow>();
  const byNamespace = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const key of keys) {
    const id = cacheKey(key);
    if (seen.has(id)) continue;
    seen.add(id);
    const cached = memoryCache.get(id);
    if (cached) {
      rows.set(id, cached);
      continue;
    }
    const ids = byNamespace.get(key.namespace) ?? [];
    ids.push(key.externalId);
    byNamespace.set(key.namespace, ids);
  }
  const now = Date.now();
  for (const [namespace, ids] of byNamespace) {
    for (let start = 0; start < ids.length; start += CACHE_QUERY_CHUNK) {
      const { data, error } = await supabase
        .from("title_id_map")
        .select("namespace, external_id, imdb_id, retry_after")
        .eq("namespace", namespace)
        .in("external_id", ids.slice(start, start + CACHE_QUERY_CHUNK));
      if (error) {
        console.error("Failed to read the title ID cache:", error.message);
        continue;
      }
      for (const row of data as CacheRow[]) {
        rows.set(
          cacheKey({ namespace: row.namespace, externalId: row.external_id }),
          row,
        );
        rememberRow(row, now);
      }
    }
  }
  return rows;
}

async function writeCache(
  rows: {
    key: ResolutionKey;
    imdbId: string | null;
    strategy: string | null;
  }[],
) {
  if (rows.length === 0) return;
  const unique = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = cacheKey(row.key);
    if (!unique.get(key)?.imdbId) unique.set(key, row);
  }
  const now = Date.now();
  const records = [...unique.values()].map(({ key, imdbId, strategy }) => ({
    namespace: key.namespace,
    external_id: key.externalId,
    imdb_id: imdbId,
    strategy,
    resolved_at: new Date(now).toISOString(),
    retry_after: imdbId
      ? null
      : new Date(now + UNRESOLVED_RETRY_MS).toISOString(),
  }));
  const { error } = await supabase
    .from("title_id_map")
    .upsert(records, { onConflict: "namespace,external_id" });
  if (error) {
    console.error("Failed to write the title ID cache:", error.message);
    return;
  }
  for (const record of records) {
    rememberRow(record, now);
  }
}

/**
 * Give every entry of a Source list its IMDb ID (ADR 0002). Entries that
 * already carry one pass through. The others go through the resolver cache,
 * then through the adapter's strategies in order. Entries that stay
 * unresolved are retried on a later refresh, never dropped for good.
 */
export async function resolveEntries(
  adapter: ProviderAdapter,
  entries: SourceEntry[],
  options: ResolveOptions = { budgetMs: DEFAULT_RESOLVE_BUDGET_MS },
) {
  const imdbIds: (string | null)[] = entries.map((entry) =>
    entry.imdbId && IMDB_TITLE_ID_PATTERN.test(entry.imdbId)
      ? entry.imdbId
      : null,
  );

  const pending: { index: number; key: ResolutionKey }[] = [];
  entries.forEach((entry, index) => {
    if (imdbIds[index]) return;
    const key = adapter.resolutionKey?.(entry);
    if (key) pending.push({ index, key });
  });

  const cached = await readCache(pending.map(({ key }) => key));
  const now = Date.now();
  const toResolve: { index: number; key: ResolutionKey }[] = [];
  for (const item of pending) {
    const row = cached.get(cacheKey(item.key));
    if (row?.imdb_id) {
      imdbIds[item.index] = row.imdb_id;
    } else if (
      !row?.retry_after ||
      new Date(row.retry_after).getTime() <= now
    ) {
      toResolve.push(item);
    }
  }

  const startedAt = Date.now();
  const capped = toResolve.slice(0, MAX_STRATEGY_ENTRIES_PER_REFRESH);
  let attempted = 0;
  for (let start = 0; start < capped.length; start += STRATEGY_CHUNK) {
    if (start > 0 && Date.now() - startedAt > options.budgetMs) break;
    const batch = capped.slice(start, start + STRATEGY_CHUNK);
    const results = new Map<number, { imdbId: string; strategy: string }>();
    const retry = new Set<number>();
    let remaining = batch;
    for (const strategy of adapter.resolverStrategies ?? []) {
      if (remaining.length === 0) break;
      if (strategy.provider && !isProviderEnabled(strategy.provider)) {
        continue;
      }
      const chunkSize = Math.max(
        1,
        Math.min(STRATEGY_CHUNK, strategy.batchSize ?? STRATEGY_CHUNK),
      );
      for (let offset = 0; offset < remaining.length; offset += chunkSize) {
        if (Date.now() - startedAt > options.budgetMs) {
          for (const { index } of remaining.slice(offset)) retry.add(index);
          break;
        }
        const chunk = remaining.slice(offset, offset + chunkSize);
        try {
          const found = await strategy.resolve(
            chunk.map(({ index }) => entries[index]),
          );
          for (const [position, imdbId] of found) {
            const item = position >= 0 ? chunk.at(position) : undefined;
            if (!item) continue;
            if (imdbId === null) retry.add(item.index);
            else if (IMDB_TITLE_ID_PATTERN.test(imdbId)) {
              results.set(item.index, { imdbId, strategy: strategy.name });
            }
          }
        } catch (error) {
          console.error(
            `ID resolver strategy ${strategy.name} failed:`,
            error instanceof Error ? error.message : error,
          );
          for (const { index } of remaining.slice(offset)) retry.add(index);
          break;
        }
      }
      remaining = remaining.filter(({ index }) => !results.has(index));
    }

    for (const [index, { imdbId }] of results) imdbIds[index] = imdbId;
    const completed = batch.filter(
      ({ index }) => results.has(index) || !retry.has(index),
    );
    attempted += completed.length;
    await writeCache(
      completed.map(({ index, key }) => ({
        key,
        imdbId: results.get(index)?.imdbId ?? null,
        strategy: results.get(index)?.strategy ?? null,
      })),
    );
    if (completed.length === 0) break;
  }
  const deferred = toResolve.length - attempted;

  const resolved: ResolvedEntry[] = [];
  const unresolvedEntries: SourceEntry[] = [];
  entries.forEach((entry, index) => {
    const imdbId = imdbIds[index];
    if (imdbId) resolved.push({ imdbId, entry });
    else unresolvedEntries.push(entry);
  });
  return { resolved, unresolvedEntries, deferred } satisfies ResolutionResult;
}
