import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { mapWithConcurrency } from "../lib/concurrency";
import { LruCache } from "../lib/lru";
import { providerFetch, RateLimiter } from "../providers/http";
import { isProviderEnabled } from "../providers/registry";
import {
  fetchTitleBatch,
  IMDB_BULK_TITLE_SLOTS,
  IMDB_TITLES_BATCH_SIZE,
} from "../services/imdb-scraper";

const CINEMETA = "https://v3-cinemeta.strem.io";
const cinemetaLimiter = new RateLimiter(20, 1000);
const METADATA_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MEMORY_TTL_MS = 6 * 60 * 60_000;
const MEMORY_MAX_ENTRIES = 50_000;
const MEMORY_MAX_WEIGHT = 32 * 1024 * 1024;
const MAX_CINEMETA_TITLES = 200;

export type EnrichedMeta = StremioMeta & { enrichedAt: string };
type PreviousMeta = StremioMeta & { enrichedAt?: string };

const memory = new LruCache<string, EnrichedMeta>({
  maxEntries: MEMORY_MAX_ENTRIES,
  maxWeight: MEMORY_MAX_WEIGHT,
  ttlMs: MEMORY_TTL_MS,
});

type PendingTitle = {
  promise: Promise<EnrichedMeta | null | undefined>;
  bulk: boolean;
};
const inFlightImdb = new Map<string, PendingTitle>();

function estimateMetaWeight(meta: StremioMeta) {
  let weight = 256 + meta.name.length + meta.description.length;
  if (meta.poster) weight += meta.poster.length;
  for (const genre of meta.genres) weight += genre.length + 4;
  if (meta.director) {
    for (const name of meta.director) weight += name.length + 4;
  }
  if (meta.cast) {
    for (const name of meta.cast) weight += name.length + 4;
  }
  return weight;
}

function remember(meta: StremioMeta, enrichedAt = new Date().toISOString()) {
  const dated: EnrichedMeta = { ...meta, enrichedAt };
  memory.set(meta.id, dated, { weight: estimateMetaWeight(meta) });
  return dated;
}

function recall(imdbId: string) {
  return memory.get(imdbId) ?? null;
}

/** Forget in-memory enriched metadata (tests). */
export function forgetEnrichedTitles() {
  memory.clear();
  inFlightImdb.clear();
}

function isFreshPrevious(
  cached: PreviousMeta | undefined,
  now: number,
): cached is EnrichedMeta {
  if (!cached?.enrichedAt) return false;
  const age = now - Date.parse(cached.enrichedAt);
  return age >= 0 && age < METADATA_MAX_AGE_MS;
}

const cinemetaMetaSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  type: z.string().nullish(),
  poster: z.string().nullish(),
  genres: z.array(z.string()).nullish(),
  genre: z.array(z.string()).nullish(),
  description: z.string().nullish(),
  imdbRating: z.string().nullish(),
  releaseInfo: z.string().nullish(),
  year: z.string().nullish(),
  runtime: z.string().nullish(),
  released: z.string().nullish(),
  director: z.array(z.string()).nullish(),
  cast: z.array(z.string()).nullish(),
});

const cinemetaResponseSchema = z.object({
  meta: cinemetaMetaSchema.nullish(),
});

async function fetchCinemeta(imdbId: string, typeHint?: "movie" | "series") {
  const types: ("movie" | "series")[] = typeHint
    ? [typeHint]
    : ["movie", "series"];
  for (const type of types) {
    const response = await providerFetch(
      `${CINEMETA}/meta/${type}/${imdbId}.json`,
      { limiter: cinemetaLimiter },
    );
    if (!response.ok) continue;
    const { meta } = cinemetaResponseSchema.parse(await response.json());
    if (!meta?.name) continue;
    const released =
      meta.released && !Number.isNaN(Date.parse(meta.released))
        ? new Date(meta.released).toISOString()
        : undefined;
    return {
      id: imdbId,
      name: meta.name,
      poster: meta.poster ?? null,
      posterShape: "poster",
      type,
      genres: meta.genres ?? meta.genre ?? [],
      description: meta.description ?? "",
      ...(meta.imdbRating ? { imdbRating: meta.imdbRating } : {}),
      ...(meta.releaseInfo || meta.year
        ? { releaseInfo: (meta.releaseInfo ?? meta.year ?? "").slice(0, 4) }
        : {}),
      ...(meta.runtime ? { runtime: meta.runtime.replace(/ min$/, "m") } : {}),
      ...(released ? { released } : {}),
      ...(meta.director?.length ? { director: meta.director } : {}),
      ...(meta.cast?.length ? { cast: meta.cast.slice(0, 5) } : {}),
    } satisfies StremioMeta;
  }
  return null;
}

export interface TitleToEnrich {
  imdbId: string;
  type?: "movie" | "series";
}

interface EnrichmentSession {
  readonly failed: boolean;
  enqueue(titles: TitleToEnrich[]): void;
  finish(allTitles: TitleToEnrich[]): Promise<Map<string, EnrichedMeta>>;
  cancel(): void;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

/**
 * Pipeline metadata enrichment alongside ID resolution. Full 250-title IMDb
 * batches start as soon as previous cached metadata is known, while short
 * lists wait for `finish` so they go out in one fast single-batch request.
 */
export function createEnrichmentSession(
  previousSource:
    | ReadonlyMap<string, PreviousMeta>
    | Promise<ReadonlyMap<string, PreviousMeta>> = new Map(),
  options: { expectedCount?: number } = {},
) {
  const expectedCount = options.expectedCount ?? 0;
  const allowStreaming = expectedCount > IMDB_TITLES_BATCH_SIZE;
  const expectedBatches = Math.max(
    1,
    Math.ceil(expectedCount / IMDB_TITLES_BATCH_SIZE),
  );

  let previous: ReadonlyMap<string, PreviousMeta> | null = isPromiseLike(
    previousSource,
  )
    ? null
    : previousSource;
  let cancelled = false;
  let imdbFailed = false;
  let joinedFailure = false;
  let loggedImdbFailure = false;
  let dispatchedBatches = 0;
  let completedBatches = 0;
  let finishedEnqueue = false;

  const known = new Map<string, EnrichedMeta>();
  const queuedIds = new Set<string>();
  const prePreviousBuffer: TitleToEnrich[] = [];
  const pendingIds: string[] = [];
  const batchQueue: { ids: string[]; bulk: boolean }[] = [];
  const activeWorkers = new Set<Promise<void>>();

  function remainingBatches() {
    if (finishedEnqueue) {
      return Math.max(1, dispatchedBatches - completedBatches);
    }
    return Math.max(
      1,
      Math.max(expectedBatches, dispatchedBatches) - completedBatches,
    );
  }

  const previousReady = isPromiseLike(previousSource)
    ? previousSource.then(
        (map) => {
          previous = map;
          if (!cancelled && prePreviousBuffer.length > 0) {
            const buffered = prePreviousBuffer.splice(0);
            ingestTitles(buffered);
            if (allowStreaming) drainFullBatches();
          }
          return map;
        },
        () => {
          previous = new Map();
          return previous;
        },
      )
    : Promise.resolve(previousSource);

  function logImdbFailure(error: unknown) {
    if (loggedImdbFailure) return;
    loggedImdbFailure = true;
    console.error(
      "IMDb title lookup failed, falling back to Cinemeta:",
      error instanceof Error ? error.message : error,
    );
  }

  function ingestTitles(titles: TitleToEnrich[]) {
    if (!previous) {
      for (const title of titles) prePreviousBuffer.push(title);
      return;
    }
    const now = Date.now();
    for (const title of titles) {
      const id = title.imdbId;
      if (known.has(id) || queuedIds.has(id)) continue;
      const cached = previous.get(id);
      if (isFreshPrevious(cached, now)) {
        known.set(id, { ...cached, enrichedAt: cached.enrichedAt });
        continue;
      }
      const fromMemory = recall(id);
      if (fromMemory) {
        known.set(id, fromMemory);
        continue;
      }
      queuedIds.add(id);
      pendingIds.push(id);
    }
  }

  async function runBatch(ids: string[], bulk: boolean) {
    if (cancelled || imdbFailed || !isProviderEnabled("imdb")) return;
    const toFetch: string[] = [];
    const joined: Promise<void>[] = [];
    for (const id of ids) {
      const fromMemory = recall(id);
      if (fromMemory) {
        known.set(id, fromMemory);
        continue;
      }
      const existing = inFlightImdb.get(id);
      if (existing && (bulk || !existing.bulk)) {
        joined.push(
          existing.promise.then((meta) => {
            if (meta === undefined) joinedFailure = true;
            if (meta) known.set(id, meta);
          }),
        );
        continue;
      }
      toFetch.push(id);
    }

    if (toFetch.length > 0) {
      const batchDeferred = Promise.withResolvers<Map<
        string,
        EnrichedMeta
      > | null>();
      const registered: { id: string; entry: PendingTitle }[] = [];
      for (const id of toFetch) {
        const entry = {
          promise: batchDeferred.promise.then((map) =>
            map ? (map.get(id) ?? null) : undefined,
          ),
          bulk,
        };
        if (!inFlightImdb.has(id)) {
          inFlightImdb.set(id, entry);
          registered.push({ id, entry });
        }
      }
      try {
        const metas = await fetchTitleBatch(toFetch, {
          bulk,
          priority: bulk ? remainingBatches : 0,
        });
        const enrichedAt = new Date().toISOString();
        const resolvedMap = new Map<string, EnrichedMeta>();
        for (const meta of metas) {
          const dated = remember(meta, enrichedAt);
          resolvedMap.set(meta.id, dated);
          known.set(meta.id, dated);
        }
        batchDeferred.resolve(resolvedMap);
      } catch (error) {
        imdbFailed = true;
        logImdbFailure(error);
        batchDeferred.resolve(null);
      } finally {
        for (const { id, entry } of registered) {
          if (inFlightImdb.get(id) === entry) inFlightImdb.delete(id);
        }
      }
    }

    if (joined.length > 0) await Promise.all(joined);
  }

  function startWorkers() {
    if (cancelled || imdbFailed || !isProviderEnabled("imdb")) return;
    while (
      batchQueue.length > 0 &&
      activeWorkers.size < IMDB_BULK_TITLE_SLOTS + 1
    ) {
      const worker = (async () => {
        for (;;) {
          if (cancelled || imdbFailed) break;
          const next = batchQueue.shift();
          if (!next) break;
          try {
            await runBatch(next.ids, next.bulk);
          } finally {
            completedBatches += 1;
          }
        }
      })();
      activeWorkers.add(worker);
      void worker.finally(() => activeWorkers.delete(worker));
    }
  }

  function queueBatch(ids: string[], bulk: boolean) {
    if (
      ids.length === 0 ||
      cancelled ||
      imdbFailed ||
      !isProviderEnabled("imdb")
    )
      return;
    dispatchedBatches += 1;
    batchQueue.push({ ids, bulk });
    startWorkers();
  }

  function drainFullBatches() {
    if (!isProviderEnabled("imdb") || imdbFailed || cancelled) return;
    while (pendingIds.length >= IMDB_TITLES_BATCH_SIZE) {
      queueBatch(pendingIds.splice(0, IMDB_TITLES_BATCH_SIZE), true);
    }
  }

  return {
    get failed() {
      return imdbFailed || joinedFailure;
    },
    enqueue(titles) {
      if (cancelled || titles.length === 0) return;
      ingestTitles(titles);
      if (previous && allowStreaming) drainFullBatches();
    },
    cancel() {
      cancelled = true;
      batchQueue.length = 0;
      prePreviousBuffer.length = 0;
    },
    async finish(allTitles) {
      await previousReady;
      ingestTitles(allTitles);
      finishedEnqueue = true;
      if (isProviderEnabled("imdb") && !imdbFailed && pendingIds.length > 0) {
        const isBulk =
          dispatchedBatches > 0 || pendingIds.length > IMDB_TITLES_BATCH_SIZE;
        while (pendingIds.length > 0) {
          queueBatch(pendingIds.splice(0, IMDB_TITLES_BATCH_SIZE), isBulk);
        }
      }
      while (activeWorkers.size > 0) {
        await Promise.all(activeWorkers);
      }

      const seenMissing = new Set<string>();
      const notFromImdb: TitleToEnrich[] = [];
      for (const title of allTitles) {
        if (known.has(title.imdbId) || seenMissing.has(title.imdbId)) continue;
        seenMissing.add(title.imdbId);
        notFromImdb.push(title);
      }

      if (notFromImdb.length > 0) {
        const forCinemeta = notFromImdb.slice(0, MAX_CINEMETA_TITLES);
        await mapWithConcurrency(forCinemeta, 6, async (title) => {
          try {
            const meta = await fetchCinemeta(title.imdbId, title.type);
            if (meta) {
              known.set(meta.id, remember(meta));
            }
          } catch (error) {
            console.error(
              `Cinemeta lookup failed for ${title.imdbId}:`,
              error instanceof Error ? error.message : error,
            );
          }
        });
      }

      const result = new Map<string, EnrichedMeta>();
      for (const title of allTitles) {
        if (result.has(title.imdbId)) continue;
        const meta = known.get(title.imdbId);
        if (meta) result.set(title.imdbId, meta);
      }
      return result;
    },
  } satisfies EnrichmentSession;
}

/**
 * Stremio metadata for Titles, the same for every Provider (decision 9 in
 * STR-16). Order of sources: metadata from the previous cache generation,
 * the in-memory cache, IMDb's GraphQL API in batches (same fields and ratings
 * as IMDb Lists), then Cinemeta for anything IMDb could not answer.
 */
export async function enrichTitles(
  titles: TitleToEnrich[],
  previous: ReadonlyMap<string, PreviousMeta> = new Map(),
) {
  const session = createEnrichmentSession(previous, {
    expectedCount: titles.length,
  });
  return session.finish(titles);
}
