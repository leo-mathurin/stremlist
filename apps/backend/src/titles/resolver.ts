import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import { shareBatchSlots } from "../lib/concurrency";
import { LruCache } from "../lib/lru";
import { supabase } from "../lib/supabase";
import { isProviderEnabled } from "../providers/kill-switch";
import { currentReadPriority, withFreeSlots } from "../providers/read-priority";
import type {
  ProviderAdapter,
  ResolutionKey,
  SourceEntry,
} from "../providers/types";
import { SourceBusyError } from "../providers/types";

const UNRESOLVED_RETRY_MS = 24 * 60 * 60_000;
const MAX_STRATEGY_ENTRIES_PER_REFRESH = 300;
const CACHE_QUERY_CHUNK = 200;
export const STRATEGY_CHUNK = 50;
const cacheBatches = shareBatchSlots({ perRead: 6, extraSlots: 10 });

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
  /**
   * Only this many first entries must be resolved. The others share their
   * requests to the ID services, never cause one, and stay open for a later
   * read otherwise.
   */
  needed?: number;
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

async function readCache(keys: ResolutionKey[]) {
  const byNamespace = new Map<string, string[]>();
  for (const key of keys) {
    const ids = byNamespace.get(key.namespace);
    if (ids) ids.push(key.externalId);
    else byNamespace.set(key.namespace, [key.externalId]);
  }

  const batches: { namespace: string; externalIds: string[] }[] = [];
  for (const [namespace, externalIds] of byNamespace) {
    const unique = [...new Set(externalIds)];
    if (unique.length > CACHE_QUERY_CHUNK) unique.sort();
    for (let start = 0; start < unique.length; start += CACHE_QUERY_CHUNK) {
      batches.push({
        namespace,
        externalIds: unique.slice(start, start + CACHE_QUERY_CHUNK),
      });
    }
  }

  const rows = new Map<string, CacheRow>();
  let acceptedSize = CACHE_QUERY_CHUNK;
  await cacheBatches.run(
    batches,
    async ([{ namespace, externalIds }]) => {
      for (let start = 0; start < externalIds.length;) {
        const ids = externalIds.slice(start, start + acceptedSize);
        const { data, error, status } = await supabase
          .from("title_id_map")
          .select("external_id, imdb_id, retry_after")
          .eq("namespace", namespace)
          .in("external_id", ids);
        if (status === 414 && ids.length > 1) {
          acceptedSize = Math.min(acceptedSize, Math.floor(ids.length / 2));
          continue;
        }
        if (error) {
          console.error("Failed to read the title ID cache:", error.message);
        } else {
          for (const row of data) {
            const id = cacheKey({ namespace, externalId: row.external_id });
            rows.set(id, row);
            if (row.imdb_id) resolvedIds.set(id, row.imdb_id);
          }
        }
        start += ids.length;
      }
    },
    { priority: currentReadPriority() },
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
  entries.forEach((entry, index) => {
    if (imdbIds[index]) return;
    const key = adapter.resolutionKey?.(entry);
    if (!key) return;
    const known = resolvedIds.get(cacheKey(key));
    if (known) imdbIds[index] = known;
    else pending.push({ index, key });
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

  const needed = options.needed ?? entries.length;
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
      let parallel =
        currentReadPriority() === "interactive"
          ? (strategy.parallelBatches ?? 1)
          : 1;
      let waiting = remaining;
      while (waiting.length > 0) {
        const outOfTime = Date.now() - startedAt > options.budgetMs;
        if (outOfTime || waiting[0].index >= needed) {
          for (const { index } of waiting) retry.add(index);
          break;
        }
        const chunks = Array.from({ length: parallel }, (_, position) =>
          waiting.slice(position * chunkSize, (position + 1) * chunkSize),
        ).filter((chunk) => chunk.length > 0 && chunk[0].index < needed);
        waiting = waiting.slice(chunks.length * chunkSize);
        const reads = await Promise.allSettled(
          chunks.map((chunk, position) => {
            const read = async () =>
              strategy.resolve(chunk.map(({ index }) => entries[index]));
            return position === 0 ? read() : withFreeSlots(read);
          }),
        );
        const noSlot: typeof remaining = [];
        let failed = false;
        for (const [position, chunk] of chunks.entries()) {
          const read = reads[position];
          if (read.status === "fulfilled") {
            for (const [offset, imdbId] of read.value) {
              const item = offset >= 0 ? chunk.at(offset) : undefined;
              if (!item) continue;
              if (imdbId === null) retry.add(item.index);
              else if (IMDB_TITLE_ID_PATTERN.test(imdbId)) {
                results.set(item.index, { imdbId, strategy: strategy.name });
              }
            }
          } else if (position > 0 && read.reason instanceof SourceBusyError) {
            noSlot.push(...chunk);
          } else {
            failed = true;
            console.error(
              `ID resolver strategy ${strategy.name} failed:`,
              read.reason instanceof Error ? read.reason.message : read.reason,
            );
            for (const { index } of chunk) retry.add(index);
          }
        }
        waiting = [...noSlot, ...waiting];
        if (noSlot.length > 0) parallel = 1;
        if (failed) {
          for (const { index } of waiting) retry.add(index);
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
