import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { mapWithConcurrency, shareBatchSlots } from "../lib/concurrency";
import { LruCache } from "../lib/lru";
import { providerFetch, RateLimiter } from "../providers/http";
import type { ReadPriority } from "../providers/read-priority";
import { currentReadPriority } from "../providers/read-priority";
import { isProviderEnabled } from "../providers/registry";
import { fetchTitlesByIds } from "../services/imdb-scraper";

const CINEMETA = "https://v3-cinemeta.strem.io";
const cinemetaLimiter = new RateLimiter(20, 1000);
const METADATA_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MEMORY_TTL_MS = 6 * 60 * 60_000;
const MEMORY_MAX_ENTRIES = 50_000;
const MEMORY_MAX_WEIGHT = 32 * 1024 * 1024;
const MAX_CINEMETA_TITLES = 200;
const IMDB_BATCH_SIZE = 250;
const IMDB_MIN_BATCH_SIZE = 50;
const IMDB_BATCHES_PER_READ = 4;
const runImdbBatches = shareBatchSlots({
  perRead: IMDB_BATCHES_PER_READ,
  extraSlots: 9,
});

function imdbBatchSize(titles: number, priority: ReadPriority) {
  if (priority === "background") return IMDB_BATCH_SIZE;
  const share = Math.ceil(titles / IMDB_BATCHES_PER_READ);
  return Math.min(IMDB_BATCH_SIZE, Math.max(IMDB_MIN_BATCH_SIZE, share));
}

export type EnrichedMeta = StremioMeta & { enrichedAt: string };
type PreviousMeta = StremioMeta & { enrichedAt?: string };

const memory = new LruCache<string, EnrichedMeta>({
  maxEntries: MEMORY_MAX_ENTRIES,
  maxWeight: MEMORY_MAX_WEIGHT,
  ttlMs: MEMORY_TTL_MS,
});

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

function remember(meta: StremioMeta) {
  const dated: EnrichedMeta = { ...meta, enrichedAt: new Date().toISOString() };
  memory.set(meta.id, dated, { weight: estimateMetaWeight(meta) });
  return dated;
}

function recall(imdbId: string) {
  return memory.get(imdbId) ?? null;
}

/** Forget in-memory enriched metadata (tests). */
export function forgetEnrichedTitles() {
  memory.clear();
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

/**
 * Stremio metadata for Titles, the same for every Provider (decision 9 in
 * STR-16). Order of sources: metadata from the previous cache generation,
 * the in-memory cache, IMDb's GraphQL API in batches (same fields and ratings
 * as IMDb Lists), then Cinemeta for anything IMDb could not answer.
 */
export async function enrichTitles(
  titles: TitleToEnrich[],
  previous: ReadonlyMap<string, PreviousMeta> = new Map(),
  options?: { onImdbFailure?: () => void },
) {
  const result = new Map<string, EnrichedMeta>();
  const missing: TitleToEnrich[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  for (const title of titles) {
    if (seen.has(title.imdbId)) continue;
    seen.add(title.imdbId);
    const cached = previous.get(title.imdbId);
    if (isFreshPrevious(cached, now)) {
      result.set(title.imdbId, { ...cached, enrichedAt: cached.enrichedAt });
      continue;
    }
    const fromMemory = recall(title.imdbId);
    if (fromMemory) {
      result.set(title.imdbId, fromMemory);
      continue;
    }
    missing.push(title);
  }

  if (missing.length === 0) return result;

  if (isProviderEnabled("imdb")) {
    const imdbIds = missing.map((title) => title.imdbId);
    const priority = currentReadPriority();
    const size = imdbBatchSize(imdbIds.length, priority);
    const batches: string[][] = [];
    for (let start = 0; start < imdbIds.length; start += size) {
      batches.push(imdbIds.slice(start, start + size));
    }
    let failed = false;
    await runImdbBatches(
      batches,
      async (batch) => {
        if (failed) return;
        try {
          const imdbMetas = await fetchTitlesByIds(batch);
          for (const meta of imdbMetas.values()) {
            result.set(meta.id, remember(meta));
          }
        } catch (error) {
          if (failed) return;
          failed = true;
          options?.onImdbFailure?.();
          console.error(
            "IMDb title lookup failed, falling back to Cinemeta:",
            error instanceof Error ? error.message : error,
          );
        }
      },
      priority,
    );
  }

  const notFromImdb = missing
    .filter((title) => !result.has(title.imdbId))
    .slice(0, MAX_CINEMETA_TITLES);

  await mapWithConcurrency(notFromImdb, 6, async (title) => {
    try {
      const meta = await fetchCinemeta(title.imdbId, title.type);
      if (meta) {
        result.set(meta.id, remember(meta));
      }
    } catch (error) {
      console.error(
        `Cinemeta lookup failed for ${title.imdbId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  });

  return result;
}
