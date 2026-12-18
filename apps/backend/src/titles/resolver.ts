import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import { limitConcurrency } from "../lib/concurrency";
import { LruCache } from "../lib/lru";
import { postgres, sqlRead } from "../lib/postgres";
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
const SQL_QUERY_CHUNK = 500;
const STRATEGY_CHUNK = 50;

const resolvedIds = new LruCache<string, string>({
  maxEntries: 100_000,
  ttlMs: 6 * 60 * 60_000,
});

export function forgetResolvedIds() {
  resolvedIds.clear();
}

/** Time a catalog request may spend in strategies before serving what it has. */
export const DEFAULT_RESOLVE_BUDGET_MS = 10_000;

interface ResolvedEntry {
  imdbId: string;
  entry: SourceEntry;
}

interface ResolveOptions {
  /** Stop starting new chunks after this long; the rest waits for a refresh. */
  budgetMs: number;
  /** A large list stays off the short lookup queue even on its first page. */
  bulk?: boolean;
  /** Called as chunks of entries gain an IMDb ID so enrichment can overlap. */
  onResolved?: (entries: ResolvedEntry[]) => void;
}

interface ResolutionResult {
  resolved: ResolvedEntry[];
  unresolvedEntries: SourceEntry[];
  deferred: number;
}

interface CacheRow {
  external_id: string;
  imdb_id: string | null;
  retry_after: string | null;
}

function cacheKey(key: ResolutionKey) {
  return `${key.namespace}\u0000${key.externalId}`;
}

const withBulkLookupSlot = limitConcurrency(1);
const withShortLookupSlot = limitConcurrency(1);

async function loadSqlRows(namespace: string, ids: string[], bulk: boolean) {
  const sql = postgres;
  if (!sql) return null;
  return sqlRead(
    sql<CacheRow[]>`
      select external_id, imdb_id, retry_after::text
      from public.title_id_map
      where namespace = ${namespace}
        and external_id = any(${sql.array(ids, "TEXT")}::text[])
    `,
    bulk ? "bulk" : "titles",
  );
}

async function loadPostgrestRows(namespace: string, ids: string[]) {
  const rows: CacheRow[] = [];
  let size = Math.min(CACHE_QUERY_CHUNK, ids.length);
  for (let start = 0; start < ids.length;) {
    const { data, error, status } = await supabase
      .from("title_id_map")
      .select("external_id, imdb_id, retry_after")
      .eq("namespace", namespace)
      .in("external_id", ids.slice(start, start + size));
    if (status === 414 && size > 1) {
      size = Math.floor(size / 2);
      continue;
    }
    if (error)
      console.error("Failed to read the title ID cache:", error.message);
    else rows.push(...data);
    start += size;
  }
  return rows;
}

async function loadRows(namespace: string, ids: string[], bulk: boolean) {
  if (postgres) {
    const read = () => loadSqlRows(namespace, ids, bulk);
    const rows = bulk ? await read() : await withShortLookupSlot(read);
    if (rows) return rows;
  }
  return loadPostgrestRows(namespace, ids);
}

type ChunkListener = (chunk: { key: string; imdbId: string }[]) => void;

interface ActiveBatch {
  ids: string[];
  read: Promise<Map<string, CacheRow>>;
  listeners: Set<ChunkListener>;
}

function lookupLane() {
  return {
    loading: new Map<string, ActiveBatch>(),
    batches: new Map<string, ActiveBatch>(),
  };
}
const shortLookups = lookupLane();

async function loadBatch(
  lane: ReturnType<typeof lookupLane>,
  namespace: string,
  ids: string[],
  listeners: Set<ChunkListener>,
) {
  const { loading, batches } = lane;
  await Promise.resolve();
  if (batches.get(namespace)?.ids === ids) batches.delete(namespace);
  const rows = new Map<string, CacheRow>();
  const size = postgres ? SQL_QUERY_CHUNK : CACHE_QUERY_CHUNK;
  if (ids.length > size) ids.sort();

  const recordChunk = (chunkRows: CacheRow[]) => {
    const resolvedChunk: { key: string; imdbId: string }[] = [];
    for (const row of chunkRows) {
      const key = cacheKey({ namespace, externalId: row.external_id });
      rows.set(key, row);
      if (row.imdb_id) {
        resolvedIds.set(key, row.imdb_id);
        if (listeners.size > 0) {
          resolvedChunk.push({ key, imdbId: row.imdb_id });
        }
      }
    }
    if (resolvedChunk.length > 0 && listeners.size > 0) {
      for (const listener of listeners) listener(resolvedChunk);
    }
  };

  try {
    if (postgres && lane !== shortLookups) {
      let offset = 0;
      while (offset < ids.length) {
        await withBulkLookupSlot(
          async () => {
            while (offset < ids.length) {
              const chunk = ids.slice(offset, offset + size);
              offset += chunk.length;
              recordChunk(await loadRows(namespace, chunk, true));
              if (
                offset < ids.length &&
                withBulkLookupSlot.hasHigherPriority(ids.length - offset)
              ) {
                break;
              }
            }
          },
          () => ids.length - offset,
        );
      }
    } else {
      for (let i = 0; i < ids.length; i += size) {
        recordChunk(await loadRows(namespace, ids.slice(i, i + size), false));
      }
    }
    return rows;
  } finally {
    for (const externalId of ids)
      loading.delete(cacheKey({ namespace, externalId }));
  }
}

async function readCache(
  keys: ResolutionKey[],
  onChunk?: ChunkListener,
  bulk = false,
) {
  const lane =
    !bulk && keys.length <= CACHE_QUERY_CHUNK ? shortLookups : lookupLane();
  const { loading, batches } = lane;
  const reads = new Map<ActiveBatch, Set<string>>();
  for (const key of keys) {
    const id = cacheKey(key);
    let active = loading.get(id);
    if (!active) {
      const { namespace, externalId } = key;
      let batch = batches.get(namespace);
      if (!batch) {
        const ids: string[] = [];
        const listeners = new Set<ChunkListener>();
        batch = {
          ids,
          listeners,
          read: loadBatch(lane, namespace, ids, listeners),
        };
        batches.set(namespace, batch);
      }
      batch.ids.push(externalId);
      if (lane === shortLookups && batch.ids.length === CACHE_QUERY_CHUNK) {
        batches.delete(namespace);
      }
      active = batch;
      loading.set(id, active);
    }
    let requested = reads.get(active);
    if (!requested) {
      requested = new Set();
      reads.set(active, requested);
    }
    requested.add(id);
  }
  const rows = new Map<string, CacheRow>();
  await Promise.all(
    Array.from(reads, async ([active, requested]) => {
      let listener: ChunkListener | undefined;
      if (onChunk) {
        listener = (chunk) => {
          const matched: { key: string; imdbId: string }[] = [];
          for (const item of chunk) {
            if (requested.has(item.key)) matched.push(item);
          }
          if (matched.length > 0) onChunk(matched);
        };
        active.listeners.add(listener);
      }
      try {
        const batch = await active.read;
        for (const key of requested) {
          const row = batch.get(key);
          if (row) rows.set(key, row);
        }
      } finally {
        if (listener) active.listeners.delete(listener);
      }
    }),
  );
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
  const { error } = await supabase.from("title_id_map").upsert(
    [...unique.values()].map(({ key, imdbId, strategy }) => ({
      namespace: key.namespace,
      external_id: key.externalId,
      imdb_id: imdbId,
      strategy,
      resolved_at: new Date(now).toISOString(),
      retry_after: imdbId
        ? null
        : new Date(now + UNRESOLVED_RETRY_MS).toISOString(),
    })),
    { onConflict: "namespace,external_id" },
  );
  if (error) {
    console.error("Failed to write the title ID cache:", error.message);
    return;
  }
  for (const [key, { imdbId }] of unique) {
    if (imdbId) resolvedIds.set(key, imdbId);
    else resolvedIds.delete(key);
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
  const pendingByKey = options.onResolved
    ? new Map<string, SourceEntry[]>()
    : null;
  const alreadyResolved: ResolvedEntry[] = [];
  entries.forEach((entry, index) => {
    const existingImdbId = imdbIds[index];
    if (existingImdbId) {
      if (options.onResolved) {
        alreadyResolved.push({ imdbId: existingImdbId, entry });
      }
      return;
    }
    const key = adapter.resolutionKey?.(entry);
    if (!key) return;
    const id = cacheKey(key);
    const known = resolvedIds.get(id);
    if (known) {
      imdbIds[index] = known;
      if (options.onResolved) alreadyResolved.push({ imdbId: known, entry });
    } else {
      pending.push({ index, key });
      if (pendingByKey) {
        const list = pendingByKey.get(id);
        if (list) list.push(entry);
        else pendingByKey.set(id, [entry]);
      }
    }
  });
  if (alreadyResolved.length > 0) options.onResolved?.(alreadyResolved);

  const onChunk: ChunkListener | undefined =
    options.onResolved && pendingByKey
      ? (chunk) => {
          const matched: ResolvedEntry[] = [];
          for (const { key, imdbId } of chunk) {
            const matchedEntries = pendingByKey.get(key);
            if (!matchedEntries) continue;
            for (const entry of matchedEntries) {
              matched.push({ imdbId, entry });
            }
          }
          if (matched.length > 0) options.onResolved?.(matched);
        }
      : undefined;

  const cached = await readCache(
    pending.map(({ key }) => key),
    onChunk,
    options.bulk,
  );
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
  const capped =
    options.budgetMs <= 0
      ? []
      : toResolve.slice(0, MAX_STRATEGY_ENTRIES_PER_REFRESH);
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
