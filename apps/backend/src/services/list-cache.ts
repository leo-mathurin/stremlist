import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import type { TitleType } from "@stremlist/shared/constants";
import {
  isProviderId,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { scheduleBackgroundTask } from "../lib/background";
import { limitConcurrency } from "../lib/concurrency";
import { supabase } from "../lib/supabase";
import { CATALOG_PAGE_SIZE } from "./catalog-pages";
import { LruCache } from "../lib/lru";
import type { DigitalRelease } from "../titles/digital-release";
import { getR2Bucket, getR2Client } from "../lib/r2";
import {
  isNotFound,
  isPreconditionFailed,
  readJson,
  writeJson,
} from "../lib/r2-json";
import {
  connectionIdentitySchema,
  isCurrentConnection,
} from "./connection-identity";
import type {
  ConnectionIdentity,
  KnownAuthorizations,
} from "./connection-identity";
import {
  buildSortedPages,
  extractSortedPage,
  parsedFromPayload,
  parseSortedPagesEnvelope,
  SORTED_PAGES_MIN_SIZE,
  yieldToEventLoop,
} from "./sorted-pages";
import type { ParsedSortedPages, PreparedSortKey } from "./sorted-pages";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const CACHE_FORMAT_VERSION = 1;
const MEMORY_CACHE_TTL_MS = 60_000;
const MEMORY_CACHE_MAX_ENTRIES = 100;
const CATALOG_MEMORY_MAX_WEIGHT = 24 * 1024 * 1024;
const SORTED_PAGES_MEMORY_MAX_WEIGHT = 8 * 1024 * 1024;
export const SORTED_PAGES_WRITE_CONCURRENCY = 2;
export const SORTED_PAGES_MAX_PENDING_WRITES = 12;
/**
 * Reuse an unchanged catalog blob for at most one day. The 30-day R2 lifecycle
 * rule (`expire-inactive-cache`) counts from the upload, so a short window
 * keeps the blob alive at least 29 days after the last refresh, close to the
 * manifest that points to it.
 */
export const GENERATION_MAX_REUSE_AGE_MS = 24 * 60 * 60_000;
const MAX_MANIFEST_WRITE_ATTEMPTS = 4;

const stremioMetaSchema = z.object({
  id: z.string(),
  name: z.string(),
  poster: z.string().nullable(),
  posterShape: z.enum(["poster", "square", "landscape"]),
  type: z.enum(["movie", "series"]),
  genres: z.array(z.string()),
  description: z.string(),
  imdbRating: z.string().optional(),
  releaseInfo: z.string().optional(),
  director: z.array(z.string()).optional(),
  cast: z.array(z.string()).optional(),
  runtime: z.string().optional(),
  released: z.iso.datetime().optional(),
  addedAt: z.iso.datetime().optional(),
  latestEpisodeAt: z.iso.datetime().optional(),
  nextEpisodeRuntimeMinutes: z.number().int().positive().optional(),
  enrichedAt: z.iso.datetime().optional(),
  digitalReleased: z.iso.datetime().optional(),
  digitalCheckedAt: z.iso.datetime().optional(),
});

/**
 * A Title as the cache keeps it: its meta, when it joined its Source list
 * (ADR 0006), next-episode details, and when it came out to stream. These
 * fields are never served to Stremio.
 */
export type SourceMeta = StremioMeta &
  DigitalRelease & {
    addedAt?: string;
    latestEpisodeAt?: string;
    nextEpisodeRuntimeMinutes?: number;
    enrichedAt?: string;
  };

/** The canonical Catalog of one Source list, as the cache keeps it. */
export interface SourceCatalogData {
  metas: SourceMeta[];
}

const catalogObjectSchema = z.object({
  version: z.literal(CACHE_FORMAT_VERSION),
  metas: z.array(stremioMetaSchema),
});

const cacheManifestSchema = z.object({
  version: z.literal(CACHE_FORMAT_VERSION),
  generation: z.guid(),
  shuffleSeed: z.string().optional(),
  cachedAt: z.iso.datetime(),
  readStartedAt: z.iso.datetime().optional(),
  catalogKey: z.string(),
  previousCatalogKey: z.string().optional(),
  pagination: z
    .object({
      generation: z.guid(),
      shuffleSeed: z.string().optional(),
      until: z.number(),
    })
    .optional(),
  sortedPagesKey: z.string().optional(),
  previousSortedPagesKey: z.string().optional(),
  contentHash: z.string().optional(),
  generationUploadedAt: z.iso.datetime().optional(),
  metaKeys: z.array(z.string()),
  source: z.string().optional(),
  connection: connectionIdentitySchema.optional(),
  genres: z
    .object({ movie: z.array(z.string()), series: z.array(z.string()) })
    .optional(),
});

const deletedManifestSchema = z.object({
  version: z.literal(CACHE_FORMAT_VERSION),
  deleted: z.literal(true),
  deletedAt: z.iso.datetime(),
});

const storedManifestSchema = z.union([
  cacheManifestSchema,
  deletedManifestSchema,
]);

type CatalogObject = z.infer<typeof catalogObjectSchema>;
type CacheManifest = z.infer<typeof cacheManifestSchema>;

interface ManifestRead {
  manifest: CacheManifest | null;
  etag?: string;
}

interface CatalogRead {
  manifest: CacheManifest;
  catalog: CatalogObject;
}

/** The Source list a cached catalog was read from. */
export interface CacheSource {
  provider: string;
  sourceRef: string;
}

function sourceKey(source: CacheSource) {
  return `${source.provider}:${source.sourceRef}`;
}

async function servesSource(
  listId: string,
  manifest: CacheManifest,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
) {
  if (manifest.connection) {
    if (!(await isCurrentConnection(manifest.connection, authorizations)))
      return false;
    if (manifest.connection.provider === "plex") {
      const ref = manifest.source?.slice("plex:".length);
      if (!ref) return false;
      const { data, error } = await supabase
        .from("list_sync_status")
        .select("access_denied_at")
        .eq("list_id", listId.split("/")[0])
        .eq("provider", "plex")
        .eq("source_ref", ref)
        .maybeSingle();
      if (
        error ||
        (data?.access_denied_at &&
          Date.parse(manifest.readStartedAt ?? manifest.cachedAt) <=
            Date.parse(data.access_denied_at))
      )
        return false;
    }
  } else if (
    source &&
    isProviderId(source.provider) &&
    sourceRequiresConnection(source.provider, source.sourceRef)
  ) {
    return false;
  }
  return (
    !source ||
    manifest.source === undefined ||
    manifest.source === sourceKey(source)
  );
}

interface CachedList {
  shuffleSeed?: string;
  data: SourceCatalogData;
  cachedAt: Date;
  generation: string;
}

const manifestMemoryCache = new Map<
  string,
  { value: CacheManifest | null; expiresAt: number; missing: boolean }
>();
const catalogMemoryCache = new LruCache<string, CatalogObject>({
  maxEntries: MEMORY_CACHE_MAX_ENTRIES,
  maxWeight: CATALOG_MEMORY_MAX_WEIGHT,
  ttlMs: MEMORY_CACHE_TTL_MS,
});
const sortedPagesMemoryCache = new LruCache<string, ParsedSortedPages>({
  maxEntries: MEMORY_CACHE_MAX_ENTRIES,
  maxWeight: SORTED_PAGES_MEMORY_MAX_WEIGHT,
  ttlMs: MEMORY_CACHE_TTL_MS,
});
const pageMetas = new LruCache<
  string,
  { source: string; metas: SourceMeta[]; ranking?: string }
>({
  maxEntries: MEMORY_CACHE_MAX_ENTRIES,
  maxWeight: 8 * 1024 * 1024,
  ttlMs: MEMORY_CACHE_TTL_MS,
});

export function rememberPageMetas(
  listId: string,
  source: CacheSource,
  metas: SourceMeta[],
  ranking?: string,
) {
  pageMetas.set(
    listId,
    { source: sourceKey(source), metas, ranking },
    { weight: JSON.stringify(metas).length },
  );
}

/** Never let a transient ranked result satisfy a different sort or source. */
export function readRankedMetas(
  listId: string,
  source: CacheSource,
  ranking: string,
) {
  const page = pageMetas.get(listId);
  return page?.source === sourceKey(source) && page.ranking === ranking
    ? page.metas
    : undefined;
}

const preparedPage = z.object({
  source: z.string(),
  at: z.number(),
  reverse: z.boolean().default(false),
  metas: z.array(stremioMetaSchema).min(1).max(CATALOG_PAGE_SIZE),
});
function firstPageKey(listId: string, type: string) {
  return `watchlists/${listId}/first-${type}.json`;
}

export function storeFirstPage(
  listId: string,
  source: CacheSource,
  type: string,
  at: number,
  metas: SourceMeta[],
  { reverse = false }: { reverse?: boolean } = {},
) {
  return writeJson(firstPageKey(listId, type), {
    reverse,
    source: sourceKey(source),
    at,
    metas,
  });
}

export async function readFirstPage(
  listId: string,
  source: CacheSource,
  type: string,
  freshnessMs: number,
  after: number,
  reverse = false,
) {
  const page = await readJson(
    firstPageKey(listId, type),
    preparedPage,
    AbortSignal.timeout(120),
  ).catch(() => null);
  if (
    !page ||
    page.reverse !== reverse ||
    page.source !== sourceKey(source) ||
    page.at <= after ||
    page.at > Date.now() ||
    Date.now() - page.at >= freshnessMs ||
    page.metas.some((meta) => meta.type !== type)
  )
    return null;
  rememberPageMetas(listId, source, page.metas);
  return page;
}

export async function clearFirstPages(listId: string) {
  pageMetas.delete(listId);
  await Promise.all(
    ["movie", "series"].map((type) =>
      getR2Client().send(
        new DeleteObjectCommand({
          Bucket: getR2Bucket(),
          Key: firstPageKey(listId, type),
        }),
      ),
    ),
  );
}

interface SortedPagesWriteJob {
  shuffleSeed?: string;
  listId: string;
  generation: string;
  key: string;
  metas: SourceMeta[] | null;
  controller: AbortController;
  done: Promise<void>;
  finish: () => void;
}

type DeleteListener = (listId: string) => void;
const deleteListeners = new Set<DeleteListener>();

/** Subscribe to cache deletions (used to cancel in-flight background refreshes). */
export function onCachedListDeleted(listener: DeleteListener) {
  deleteListeners.add(listener);
  return () => {
    deleteListeners.delete(listener);
  };
}

interface InFlightManifestRead {
  promise: Promise<CacheManifest | null>;
  invalidate: () => void;
}

interface SortedPagesReadResult {
  pages: ParsedSortedPages | null;
  missing: boolean;
}

const inFlightManifestReads = new Map<string, InFlightManifestRead>();
const inFlightCatalogReads = new Map<string, Promise<CatalogObject | null>>();
const inFlightSortedPagesReads = new Map<
  string,
  Promise<SortedPagesReadResult>
>();
const missingSortedPages = new Set<string>();
const attemptedSortedPagesRepairs = new Set<string>();
const pendingSortedPagesWrites = new Map<string, SortedPagesWriteJob>();
const activeSortedPagesWrites = new Map<string, SortedPagesWriteJob>();
const serializeSortedPagesBuild = limitConcurrency(1);
let activeSortedPagesCount = 0;
let sortedPagesDrainScheduled = false;

function manifestKey(listId: string) {
  return `watchlists/${listId}/manifest.json`;
}

function catalogKey(listId: string, generation: string) {
  return `watchlists/${listId}/generations/${generation}.json.gz`;
}

function sortedPagesKey(listId: string, generation: string) {
  return `watchlists/${listId}/sorted-pages/${generation}.json.gz`;
}

function isOwnedSortedPagesKey(listId: string, key: string) {
  return key.startsWith(`watchlists/${listId}/sorted-pages/`);
}

function parseSourceMeta(raw: unknown) {
  const parsed = stremioMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function metaKey(meta: Pick<StremioMeta, "id" | "type">) {
  return `${meta.type}:${meta.id}`;
}

function getMemoryManifest(listId: string) {
  const entry = manifestMemoryCache.get(listId);
  manifestMemoryCache.delete(listId);
  if (!entry || entry.expiresAt <= Date.now()) return undefined;
  manifestMemoryCache.set(listId, entry);
  return entry.value;
}

function invalidateInFlightManifestRead(listId: string) {
  const inFlight = inFlightManifestReads.get(listId);
  if (!inFlight) return;
  inFlight.invalidate();
  inFlightManifestReads.delete(listId);
}

function rememberBoundedKey(set: Set<string>, key: string) {
  set.delete(key);
  set.add(key);
  while (set.size > MEMORY_CACHE_MAX_ENTRIES) {
    const oldestKey = set.values().next().value;
    if (!oldestKey) break;
    set.delete(oldestKey);
  }
}

function markMissingSortedPages(key: string) {
  if (attemptedSortedPagesRepairs.has(key)) return;
  rememberBoundedKey(missingSortedPages, key);
}

function clearSortedPagesRepairTracking(listId: string) {
  const prefix = `watchlists/${listId}/sorted-pages/`;
  for (const key of missingSortedPages) {
    if (key.startsWith(prefix)) missingSortedPages.delete(key);
  }
  for (const key of attemptedSortedPagesRepairs) {
    if (key.startsWith(prefix)) attemptedSortedPagesRepairs.delete(key);
  }
}

export function isNewCatalog(listId: string) {
  const entry = manifestMemoryCache.get(listId);
  return !!entry?.missing && entry.expiresAt > Date.now();
}

function setMemoryManifest(
  listId: string,
  value: CacheManifest | null,
  missing = false,
) {
  invalidateInFlightManifestRead(listId);
  manifestMemoryCache.delete(listId);
  manifestMemoryCache.set(listId, {
    value,
    missing,
    expiresAt: Date.now() + MEMORY_CACHE_TTL_MS,
  });
  while (manifestMemoryCache.size > MEMORY_CACHE_MAX_ENTRIES) {
    const oldestKey = manifestMemoryCache.keys().next().value;
    if (!oldestKey) break;
    manifestMemoryCache.delete(oldestKey);
  }
}

function cacheDeletedManifest(listId: string, deletedGeneration: string) {
  const entry = manifestMemoryCache.get(listId);
  if (entry?.value && entry.value.generation !== deletedGeneration) return;
  setMemoryManifest(listId, null);
}

function evictManifestGeneration(listId: string, staleGeneration: string) {
  const entry = manifestMemoryCache.get(listId);
  if (!entry) return;
  if (entry.value && entry.value.generation !== staleGeneration) return;
  manifestMemoryCache.delete(listId);
  invalidateInFlightManifestRead(listId);
}

async function readManifestFromR2(listId: string) {
  try {
    const response = await getR2Client().send(
      new GetObjectCommand({
        Bucket: getR2Bucket(),
        Key: manifestKey(listId),
      }),
    );
    if (!response.Body) return { manifest: null, etag: response.ETag };

    const parsed: unknown = JSON.parse(await response.Body.transformToString());
    const storedManifest = storedManifestSchema.parse(parsed);
    if ("deleted" in storedManifest) {
      return { manifest: null, etag: response.ETag };
    }

    const manifest = storedManifest;
    if (manifest.catalogKey !== catalogKey(listId, manifest.generation)) {
      throw new Error(`Invalid R2 catalog key for ${listId}`);
    }
    return { manifest, etag: response.ETag };
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return { manifest: null };
  }
}

/** Leave R2 capacity for fresh catalogs during a burst of cold reads. */
export function canOverlapCatalogRead() {
  return inFlightManifestReads.size < 12;
}

async function readManifest(listId: string, recheckMissing = false) {
  if (recheckMissing && isNewCatalog(listId))
    manifestMemoryCache.delete(listId);
  const cached = getMemoryManifest(listId);
  if (cached !== undefined) return cached;

  const existing = inFlightManifestReads.get(listId);
  if (existing) return existing.promise;

  let stale = false;
  const invalidate = () => {
    stale = true;
  };
  const promise = (async () => {
    const { manifest, etag }: ManifestRead = await readManifestFromR2(listId);
    if (stale) {
      const concurrentValue = getMemoryManifest(listId);
      if (concurrentValue !== undefined) return concurrentValue;
      return manifest;
    }
    if (inFlightManifestReads.get(listId)?.invalidate === invalidate) {
      inFlightManifestReads.delete(listId);
    }
    setMemoryManifest(listId, manifest, !manifest && !etag);
    return manifest;
  })().finally(() => {
    if (inFlightManifestReads.get(listId)?.invalidate === invalidate) {
      inFlightManifestReads.delete(listId);
    }
  });
  inFlightManifestReads.set(listId, { promise, invalidate });
  return promise;
}

const PAGINATION_GRACE_MS = 120_000;

function catalogView(
  listId: string,
  manifest: CacheManifest | null,
  source?: CacheSource,
) {
  const prior = manifest?.pagination;
  if (
    !manifest ||
    !prior ||
    Date.now() >= prior.until ||
    manifest.connection ||
    source?.provider !== "imdb" ||
    manifest.source !== sourceKey(source) ||
    Date.parse(manifest.cachedAt) <= 0 ||
    manifest.previousCatalogKey !== catalogKey(listId, prior.generation)
  )
    return manifest;
  return {
    ...manifest,
    generation: prior.generation,
    shuffleSeed: prior.shuffleSeed,
    catalogKey: manifest.previousCatalogKey,
    sortedPagesKey: manifest.previousSortedPagesKey,
  };
}

async function readCatalog(manifest: CacheManifest) {
  const cached = catalogMemoryCache.get(manifest.catalogKey);
  if (cached) return cached;

  const existing = inFlightCatalogReads.get(manifest.catalogKey);
  if (existing) return existing;

  const pending = (async () => {
    try {
      const response = await getR2Client().send(
        new GetObjectCommand({
          Bucket: getR2Bucket(),
          Key: manifest.catalogKey,
        }),
      );
      if (!response.Body) return null;

      const compressed = Buffer.from(
        await response.Body.transformToByteArray(),
      );
      const text = (await gunzipAsync(compressed)).toString("utf8");
      const catalog = catalogObjectSchema.parse(JSON.parse(text));
      catalogMemoryCache.set(manifest.catalogKey, catalog, {
        weight: text.length,
      });
      return catalog;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      return null;
    }
  })().finally(() => {
    if (inFlightCatalogReads.get(manifest.catalogKey) === pending) {
      inFlightCatalogReads.delete(manifest.catalogKey);
    }
  });
  inFlightCatalogReads.set(manifest.catalogKey, pending);
  return pending;
}

async function readSortedPages(key: string, expectedGeneration: string) {
  const cached = sortedPagesMemoryCache.get(key);
  if (cached && cached.generation === expectedGeneration) {
    return { pages: cached, missing: false } satisfies SortedPagesReadResult;
  }

  const existing = inFlightSortedPagesReads.get(key);
  if (existing) {
    const result = await existing;
    return result.pages && result.pages.generation === expectedGeneration
      ? result
      : ({
          pages: null,
          missing: result.missing,
        } satisfies SortedPagesReadResult);
  }

  const pending = (async () => {
    try {
      const response = await getR2Client().send(
        new GetObjectCommand({
          Bucket: getR2Bucket(),
          Key: key,
        }),
      );
      if (!response.Body) {
        return { pages: null, missing: false } satisfies SortedPagesReadResult;
      }

      const compressed = Buffer.from(
        await response.Body.transformToByteArray(),
      );
      const text = (await gunzipAsync(compressed)).toString("utf8");
      const parsed = parseSortedPagesEnvelope(
        JSON.parse(text),
        expectedGeneration,
      );
      if (!parsed) {
        return { pages: null, missing: false } satisfies SortedPagesReadResult;
      }
      sortedPagesMemoryCache.set(key, parsed, { weight: text.length });
      return { pages: parsed, missing: false } satisfies SortedPagesReadResult;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      return { pages: null, missing: true } satisfies SortedPagesReadResult;
    }
  })().finally(() => {
    if (inFlightSortedPagesReads.get(key) === pending) {
      inFlightSortedPagesReads.delete(key);
    }
  });
  inFlightSortedPagesReads.set(key, pending);
  return pending;
}

interface CachedSortedPage {
  metas: SourceMeta[];
  cachedAt: Date;
  generation: string;
  total: number;
}

export interface SortedPageReadOptions {
  source?: CacheSource;
  authorizations?: KnownAuthorizations;
  freshnessMs?: number;
  maxAgeMs?: number;
  requireNonZeroCachedAt?: boolean;
  excludeConnection?: boolean;
}

async function isSortedPageManifestEligible(
  listId: string,
  manifest: CacheManifest,
  options: SortedPageReadOptions,
) {
  if (manifest.metaKeys.length === 0) return false;
  if (options.excludeConnection && manifest.connection !== undefined) {
    return false;
  }
  const cachedAtMs = Date.parse(manifest.cachedAt);
  if (!Number.isFinite(cachedAtMs)) return false;
  if (options.requireNonZeroCachedAt && cachedAtMs <= 0) return false;
  if (
    options.freshnessMs !== undefined &&
    (cachedAtMs <= 0 || Date.now() - cachedAtMs >= options.freshnessMs)
  ) {
    return false;
  }
  if (
    options.maxAgeMs !== undefined &&
    (cachedAtMs <= 0 || Date.now() - cachedAtMs > options.maxAgeMs)
  ) {
    return false;
  }
  if (
    !manifest.sortedPagesKey ||
    manifest.sortedPagesKey !== sortedPagesKey(listId, manifest.generation)
  ) {
    return false;
  }
  return servesSource(listId, manifest, options.source, options.authorizations);
}

/**
 * Reads a precomputed first page for a global sort from the compact per-generation
 * R2 object without downloading, decompressing, or sorting the full catalog.
 * Returns null on any miss, authorization failure, staleness mismatch, warm full
 * catalog in memory, or malformed payload so the caller falls back cleanly.
 */
export async function getCachedSortedPage(
  listId: string,
  type: TitleType,
  sortKey: PreparedSortKey,
  options: SortedPageReadOptions = {},
) {
  try {
    let manifest = catalogView(
      listId,
      await readManifest(listId),
      options.source,
    );
    if (
      !manifest ||
      !(await isSortedPageManifestEligible(listId, manifest, options)) ||
      !manifest.sortedPagesKey
    ) {
      return null;
    }

    const warm = sortedPagesMemoryCache.get(manifest.sortedPagesKey);
    if (warm && warm.generation === manifest.generation) {
      const metas = extractSortedPage(warm, type, sortKey, parseSourceMeta);
      if (!metas) return null;
      return {
        metas,
        cachedAt: new Date(manifest.cachedAt),
        generation: manifest.generation,
        total: manifest.metaKeys.length,
      } satisfies CachedSortedPage;
    }

    if (catalogMemoryCache.has(manifest.catalogKey)) return null;

    let result = await readSortedPages(
      manifest.sortedPagesKey,
      manifest.generation,
    );
    if (!result.pages) {
      evictManifestGeneration(listId, manifest.generation);
      const refreshed = catalogView(
        listId,
        await readManifest(listId),
        options.source,
      );
      const refreshedKey = refreshed?.sortedPagesKey;
      if (!refreshed || !refreshedKey) {
        return null;
      }
      if (refreshed.generation === manifest.generation) {
        if (
          result.missing &&
          refreshedKey === sortedPagesKey(listId, refreshed.generation)
        ) {
          markMissingSortedPages(refreshedKey);
        }
        return null;
      }
      if (
        !(await isSortedPageManifestEligible(listId, refreshed, options)) ||
        catalogMemoryCache.has(refreshed.catalogKey)
      ) {
        return null;
      }
      manifest = refreshed;
      result = await readSortedPages(refreshedKey, refreshed.generation);
      if (!result.pages) {
        if (result.missing) {
          markMissingSortedPages(refreshedKey);
        }
        return null;
      }
    }

    const metas = extractSortedPage(
      result.pages,
      type,
      sortKey,
      parseSourceMeta,
    );
    if (!metas) return null;
    return {
      metas,
      cachedAt: new Date(manifest.cachedAt),
      generation: manifest.generation,
      total: manifest.metaKeys.length,
    } satisfies CachedSortedPage;
  } catch (error) {
    console.error(`Failed to read R2 sorted pages for ${listId}:`, error);
    return null;
  }
}

async function readCatalogWithManifestRefresh(
  listId: string,
  manifest: CacheManifest,
) {
  const catalog = await readCatalog(manifest);
  if (catalog) return { manifest, catalog } satisfies CatalogRead;

  evictManifestGeneration(listId, manifest.generation);
  const refreshedManifest = await readManifest(listId);
  if (
    !refreshedManifest ||
    refreshedManifest.generation === manifest.generation
  ) {
    return null;
  }

  const refreshedCatalog = await readCatalog(refreshedManifest);
  if (!refreshedCatalog) return null;
  return {
    manifest: refreshedManifest,
    catalog: refreshedCatalog,
  } satisfies CatalogRead;
}

function collectGenres(metas: StremioMeta[], type: StremioMeta["type"]) {
  return [
    ...new Set(
      metas
        .filter((meta) => meta.type === type)
        .flatMap((meta) => meta.genres)
        .filter((genre) => genre.trim().length > 0),
    ),
  ].sort();
}

function uniqueMetas(metas: SourceMeta[]) {
  const seen = new Set<string>();
  return metas.filter((meta) => {
    const key = metaKey(meta);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hasSortedKey(keys: string[], target: string) {
  let low = 0;
  let high = keys.length - 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = keys[middle];
    if (candidate === target) return true;
    if (candidate < target) low = middle + 1;
    else high = middle - 1;
  }

  return false;
}

export async function getCachedListSummary(
  listId: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
) {
  try {
    const manifest = await readManifest(listId);
    if (
      !manifest ||
      !(await servesSource(listId, manifest, source, authorizations))
    )
      return null;
    return manifest.genres ?? null;
  } catch (error) {
    console.error(`Failed to read R2 cache summary for ${listId}:`, error);
    return null;
  }
}

/**
 * When the cached Catalog of a List was written and how many Titles it has,
 * from the manifest only. Null when nothing is cached or the cache was marked
 * stale.
 */
export async function getCachedListInfo(listId: string, source?: CacheSource) {
  try {
    const manifest = await readManifest(listId);
    if (
      !manifest ||
      !(await servesSource(listId, manifest, source)) ||
      new Date(manifest.cachedAt).getTime() <= 0
    ) {
      return null;
    }
    return {
      cachedAt: manifest.cachedAt,
      titleCount: manifest.metaKeys.length,
    };
  } catch (error) {
    console.error(`Failed to read R2 cache info for ${listId}:`, error);
    return null;
  }
}

/**
 * Lightweight manifest-only metadata for a cached List. Never downloads or
 * decompresses the full `/generations/` blob, and preserves `cachedAt = 0` so
 * callers can distinguish `markCachedListStale` from a missing cache.
 */
export async function getCachedListMeta(
  listId: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
) {
  try {
    const manifest = await readManifest(listId, true);
    if (
      !manifest ||
      !(await servesSource(listId, manifest, source, authorizations))
    ) {
      return null;
    }
    const cachedAt = new Date(manifest.cachedAt);
    if (!Number.isFinite(cachedAt.getTime())) return null;
    return {
      cachedAt,
      metaCount: manifest.metaKeys.length,
      hasConnection: manifest.connection !== undefined,
    };
  } catch (error) {
    console.error(`Failed to read R2 cache metadata for ${listId}:`, error);
    return null;
  }
}

/**
 * The cached catalog of a List. With `source`, a catalog read from another
 * Source list (the List was edited since) is a miss.
 */
export async function getCachedList(
  listId: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
  forPagination = false,
) {
  try {
    const latest = await readManifest(listId);
    const manifest = forPagination
      ? catalogView(listId, latest, source)
      : latest;
    if (!manifest) return null;

    const current = await readCatalogWithManifestRefresh(listId, manifest);
    if (
      !current ||
      current.catalog.metas.length === 0 ||
      !(await servesSource(listId, current.manifest, source, authorizations))
    ) {
      return null;
    }

    if (current.manifest.generation === latest?.generation)
      maybeScheduleSortedPagesRepair(
        listId,
        current.manifest,
        current.catalog.metas,
      );

    return {
      data: { metas: current.catalog.metas },
      cachedAt: new Date(current.manifest.cachedAt),
      generation: current.manifest.generation,
      shuffleSeed: current.manifest.shuffleSeed,
    } satisfies CachedList;
  } catch (error) {
    console.error(`Failed to read R2 cache for ${listId}:`, error);
    return null;
  }
}

function contentHashOf(catalogJson: string) {
  return createHash("sha256").update(catalogJson).digest("hex");
}

function canReuseGeneration(
  manifest: CacheManifest,
  contentHash: string,
  now: number,
) {
  if (manifest.contentHash !== contentHash || !manifest.generationUploadedAt) {
    return false;
  }
  const uploadedAt = Date.parse(manifest.generationUploadedAt);
  return (
    Number.isFinite(uploadedAt) &&
    now - uploadedAt < GENERATION_MAX_REUSE_AGE_MS
  );
}

async function deleteObsoleteGeneration(listId: string, key: string) {
  try {
    await getR2Client().send(
      new DeleteObjectCommand({
        Bucket: getR2Bucket(),
        Key: key,
      }),
    );
    catalogMemoryCache.delete(key);
  } catch (error) {
    if (isNotFound(error)) {
      catalogMemoryCache.delete(key);
      return;
    }
    console.error(
      `Failed to delete obsolete R2 catalog generation ${key} for ${listId}:`,
      error,
    );
  }
}

async function deleteObsoleteSortedPages(listId: string, key: string) {
  if (!isOwnedSortedPagesKey(listId, key)) return;
  try {
    await getR2Client().send(
      new DeleteObjectCommand({
        Bucket: getR2Bucket(),
        Key: key,
      }),
    );
    sortedPagesMemoryCache.delete(key);
  } catch (error) {
    if (isNotFound(error)) {
      sortedPagesMemoryCache.delete(key);
      return;
    }
    console.error(
      `Failed to delete obsolete R2 sorted pages ${key} for ${listId}:`,
      error,
    );
  }
}

function cancelPendingSortedPagesWrite(listId: string) {
  const pending = pendingSortedPagesWrites.get(listId);
  if (!pending) return;
  pendingSortedPagesWrites.delete(listId);
  pending.metas = null;
  pending.controller.abort();
  pending.finish();
}

function abortSortedPagesWrite(listId: string) {
  cancelPendingSortedPagesWrite(listId);
  const active = activeSortedPagesWrites.get(listId);
  if (active) {
    active.metas = null;
    active.controller.abort();
    activeSortedPagesWrites.delete(listId);
  }
}

function scheduleSortedPagesDrain() {
  if (sortedPagesDrainScheduled) return;
  sortedPagesDrainScheduled = true;
  void yieldToEventLoop().then(() => {
    sortedPagesDrainScheduled = false;
    drainSortedPagesWrites();
  });
}

function drainSortedPagesWrites() {
  while (
    activeSortedPagesCount < SORTED_PAGES_WRITE_CONCURRENCY &&
    pendingSortedPagesWrites.size > 0
  ) {
    const nextKey = pendingSortedPagesWrites.keys().next().value;
    if (!nextKey) break;
    const job = pendingSortedPagesWrites.get(nextKey);
    pendingSortedPagesWrites.delete(nextKey);
    if (!job || job.controller.signal.aborted) {
      if (job) {
        job.metas = null;
        job.finish();
      }
      continue;
    }
    activeSortedPagesCount += 1;
    activeSortedPagesWrites.set(job.listId, job);
    void runSortedPagesWrite(job);
  }
}

async function runSortedPagesWrite(job: SortedPagesWriteJob) {
  try {
    let built = await serializeSortedPagesBuild(async () => {
      if (job.controller.signal.aborted) return null;
      await yieldToEventLoop();
      const metas = job.metas;
      job.metas = null;
      if (!metas || job.controller.signal.aborted) return null;
      const payload = await buildSortedPages(metas, job.generation, {
        shuffleSeed: job.shuffleSeed,
        signal: job.controller.signal,
      });
      if (!payload || job.controller.signal.aborted) return null;
      const json = JSON.stringify(payload);
      return {
        payload,
        jsonBuffer: Buffer.from(json),
        jsonLength: json.length,
      };
    });
    if (!built || job.controller.signal.aborted) return;

    const { payload, jsonLength } = built;
    const compressed = await gzipAsync(built.jsonBuffer);
    built = null;
    if (job.controller.signal.aborted) return;

    await getR2Client().send(
      new PutObjectCommand({
        Bucket: getR2Bucket(),
        Key: job.key,
        Body: compressed,
        ContentType: "application/json",
        ContentEncoding: "gzip",
        CacheControl: "private, max-age=0, must-revalidate",
      }),
      { abortSignal: job.controller.signal },
    );
    const currentEntry = manifestMemoryCache.get(job.listId);
    const deleted = currentEntry !== undefined && currentEntry.value === null;
    if (job.controller.signal.aborted || deleted) {
      await deleteObsoleteSortedPages(job.listId, job.key);
      return;
    }
    sortedPagesMemoryCache.set(job.key, parsedFromPayload(payload), {
      weight: jsonLength,
    });
  } catch (error) {
    if (job.controller.signal.aborted) return;
    console.warn(
      `Failed to store R2 sorted pages ${job.key} for ${job.listId}:`,
      error instanceof Error ? error.message : error,
    );
  } finally {
    job.metas = null;
    if (activeSortedPagesWrites.get(job.listId) === job) {
      activeSortedPagesWrites.delete(job.listId);
    }
    activeSortedPagesCount -= 1;
    job.finish();
    if (pendingSortedPagesWrites.size > 0) {
      scheduleSortedPagesDrain();
    }
  }
}

function scheduleSortedPagesWrite(
  listId: string,
  generation: string,
  key: string,
  metas: SourceMeta[],
  shuffleSeed?: string,
) {
  missingSortedPages.delete(key);
  abortSortedPagesWrite(listId);
  while (pendingSortedPagesWrites.size >= SORTED_PAGES_MAX_PENDING_WRITES) {
    const oldestKey = pendingSortedPagesWrites.keys().next().value;
    if (!oldestKey) break;
    cancelPendingSortedPagesWrite(oldestKey);
  }
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  pendingSortedPagesWrites.set(listId, {
    shuffleSeed,
    listId,
    generation,
    key,
    metas,
    controller: new AbortController(),
    done,
    finish,
  });
  scheduleSortedPagesDrain();
  scheduleBackgroundTask(() => done);
  return done;
}

function maybeScheduleSortedPagesRepair(
  listId: string,
  manifest: CacheManifest,
  metas: SourceMeta[],
) {
  if (
    listId.includes("/sources/") ||
    metas.length < SORTED_PAGES_MIN_SIZE ||
    !manifest.sortedPagesKey
  ) {
    return;
  }
  const expectedKey = sortedPagesKey(listId, manifest.generation);
  if (
    manifest.sortedPagesKey !== expectedKey ||
    !missingSortedPages.has(expectedKey)
  ) {
    return;
  }
  missingSortedPages.delete(expectedKey);
  if (
    attemptedSortedPagesRepairs.has(expectedKey) ||
    sortedPagesMemoryCache.has(expectedKey)
  ) {
    return;
  }
  if (
    getMemoryManifest(listId)?.generation !== manifest.generation ||
    pendingSortedPagesWrites.has(listId) ||
    activeSortedPagesWrites.has(listId) ||
    pendingSortedPagesWrites.size >= SORTED_PAGES_MAX_PENDING_WRITES
  ) {
    return;
  }
  rememberBoundedKey(attemptedSortedPagesRepairs, expectedKey);
  void scheduleSortedPagesWrite(
    listId,
    manifest.generation,
    expectedKey,
    metas,
    manifest.shuffleSeed,
  );
}

/**
 * Ensures the compact per-generation `sorted-pages` object is built and stored
 * in R2 for a large single-source list (used by save prewarm so initial
 * preparation completes end-to-end). No-op for small or merged lists.
 */
export async function ensureSortedPagesPrepared(
  listId: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
) {
  if (listId.includes("/sources/")) return;

  const existingJob =
    pendingSortedPagesWrites.get(listId) ?? activeSortedPagesWrites.get(listId);
  if (existingJob) {
    await existingJob.done;
    if (!existingJob.controller.signal.aborted) return;
  }

  const manifest = await readManifest(listId);
  if (
    !manifest ||
    manifest.metaKeys.length < SORTED_PAGES_MIN_SIZE ||
    !(await servesSource(listId, manifest, source, authorizations))
  ) {
    return;
  }

  const expectedKey = sortedPagesKey(listId, manifest.generation);
  if (manifest.sortedPagesKey === expectedKey) {
    const existing = await readSortedPages(expectedKey, manifest.generation);
    if (existing.pages) return;
  }

  const current = await readCatalogWithManifestRefresh(listId, manifest);
  if (
    !current ||
    current.catalog.metas.length < SORTED_PAGES_MIN_SIZE ||
    !(await servesSource(listId, current.manifest, source, authorizations))
  ) {
    return;
  }

  const targetKey = sortedPagesKey(listId, current.manifest.generation);
  if (current.manifest.sortedPagesKey !== targetKey) {
    for (let attempt = 1; ; attempt++) {
      const latest = await readManifestFromR2(listId);
      if (
        !latest.manifest ||
        !latest.etag ||
        latest.manifest.generation !== current.manifest.generation
      ) {
        return;
      }
      if (latest.manifest.sortedPagesKey === targetKey) break;
      const updated: CacheManifest = {
        ...latest.manifest,
        sortedPagesKey: targetKey,
      };
      try {
        await writeJson(manifestKey(listId), updated, { etag: latest.etag });
        setMemoryManifest(listId, updated);
        break;
      } catch (error) {
        if (
          isPreconditionFailed(error) &&
          attempt < MAX_MANIFEST_WRITE_ATTEMPTS
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  await scheduleSortedPagesWrite(
    listId,
    current.manifest.generation,
    targetKey,
    current.catalog.metas,
    current.manifest.shuffleSeed,
  );
}

export interface WriteCachedListOptions {
  createOnly?: boolean;
  initialShuffleSeed?: string;
  /**
   * Only update an existing non-connection cache matching `source`. Prevents
   * background refreshes from resurrecting a deleted list or overwriting a
   * list that was edited to a different source.
   */
  onlyUpdateExisting?: boolean;
}

/** Publish an immutable generation and return its pagination seed. */
export async function writeCachedList(
  listId: string,
  listData: SourceCatalogData,
  cachedAt?: Date,
  source?: CacheSource,
  connection?: ConnectionIdentity,
  readStartedAt?: Date,
): Promise<string>;
export async function writeCachedList(
  listId: string,
  listData: SourceCatalogData,
  cachedAt: Date | undefined,
  source: CacheSource | undefined,
  connection: ConnectionIdentity | undefined,
  readStartedAt: Date | undefined,
  options: WriteCachedListOptions & { onlyUpdateExisting: true },
): Promise<string | null>;
export async function writeCachedList(
  listId: string,
  listData: SourceCatalogData,
  cachedAt?: Date,
  source?: CacheSource,
  connection?: ConnectionIdentity,
  readStartedAt?: Date,
  options?: WriteCachedListOptions,
): Promise<string | null>;
export async function writeCachedList(
  listId: string,
  listData: SourceCatalogData,
  cachedAt = new Date(),
  source?: CacheSource,
  connection?: ConnectionIdentity,
  readStartedAt?: Date,
  options?: WriteCachedListOptions,
) {
  pageMetas.delete(listId);
  const metas = uniqueMetas(listData.metas);
  const matchesExistingPublicSource = (manifest: CacheManifest | null) =>
    manifest !== null &&
    !manifest.connection &&
    (!source ||
      manifest.source === undefined ||
      manifest.source === sourceKey(source));

  if (metas.length === 0) {
    if (options?.createOnly) return null;
    if (options?.onlyUpdateExisting) {
      const current = await readManifestFromR2(listId);
      if (!matchesExistingPublicSource(current.manifest)) return null;
      return (await removeCachedList(listId, current)) ? randomUUID() : null;
    }
    await deleteCachedList(listId);
    return randomUUID();
  }

  const catalog = catalogObjectSchema.parse({
    version: CACHE_FORMAT_VERSION,
    metas,
  });
  const catalogJson = JSON.stringify(catalog);
  if (source && options?.createOnly) {
    pageMetas.set(
      listId,
      { source: sourceKey(source), metas },
      { weight: catalogJson.length },
    );
  }
  const contentHash = contentHashOf(catalogJson);
  const metaKeys = catalog.metas.map(metaKey).sort();
  const genres = {
    movie: collectGenres(catalog.metas, "movie"),
    series: collectGenres(catalog.metas, "series"),
  };

  let compressedCatalog: Buffer | null = null;
  let uploaded: {
    generation: string;
    catalogKey: string;
    uploadedAt: string;
  } | null = null;

  for (let attempt = 1; ; attempt++) {
    const current: ManifestRead = options?.createOnly
      ? { manifest: null }
      : await readManifestFromR2(listId);
    if (
      options?.onlyUpdateExisting &&
      !matchesExistingPublicSource(current.manifest)
    ) {
      if (uploaded) {
        await deleteObsoleteGeneration(listId, uploaded.catalogKey);
      }
      return null;
    }
    if (current.manifest && !current.etag) {
      throw new Error(`R2 manifest for ${listId} is missing an ETag`);
    }

    const now = Date.now();
    const reuse =
      current.manifest !== null &&
      canReuseGeneration(current.manifest, contentHash, now);

    let generation: string;
    let nextCatalogKey: string;
    let generationUploadedAt: string;
    let previousCatalogKey: string | undefined;
    let obsoleteCatalogKey: string | undefined;
    let nextSortedPagesKey: string | undefined;
    let previousSortedPagesKey: string | undefined;
    let obsoleteSortedPagesKey: string | undefined;
    let shouldBuildSortedPages = false;
    const wantsSortedPages =
      !listId.includes("/sources/") &&
      catalog.metas.length >= SORTED_PAGES_MIN_SIZE;

    if (reuse && current.manifest) {
      generation = current.manifest.generation;
      nextCatalogKey = current.manifest.catalogKey;
      generationUploadedAt =
        current.manifest.generationUploadedAt ?? new Date(now).toISOString();
      previousCatalogKey =
        current.manifest.previousCatalogKey &&
        current.manifest.previousCatalogKey !== nextCatalogKey
          ? current.manifest.previousCatalogKey
          : undefined;
      if (wantsSortedPages) {
        nextSortedPagesKey = sortedPagesKey(listId, generation);
        shouldBuildSortedPages =
          current.manifest.sortedPagesKey !== nextSortedPagesKey;
      }
      previousSortedPagesKey =
        current.manifest.previousSortedPagesKey &&
        current.manifest.previousSortedPagesKey !== nextSortedPagesKey
          ? current.manifest.previousSortedPagesKey
          : undefined;
    } else {
      if (!uploaded) {
        compressedCatalog ??= await gzipAsync(Buffer.from(catalogJson));
        const nextGeneration = randomUUID();
        const nextKey = catalogKey(listId, nextGeneration);
        const uploadedAt = new Date(now).toISOString();
        await getR2Client().send(
          new PutObjectCommand({
            Bucket: getR2Bucket(),
            Key: nextKey,
            Body: compressedCatalog,
            ContentType: "application/json",
            ContentEncoding: "gzip",
            CacheControl: "private, max-age=0, must-revalidate",
          }),
        );
        compressedCatalog = null;
        uploaded = {
          generation: nextGeneration,
          catalogKey: nextKey,
          uploadedAt,
        };
      }
      generation = uploaded.generation;
      nextCatalogKey = uploaded.catalogKey;
      generationUploadedAt = uploaded.uploadedAt;
      previousCatalogKey =
        current.manifest && current.manifest.catalogKey !== nextCatalogKey
          ? current.manifest.catalogKey
          : undefined;
      const candidateObsolete = current.manifest?.previousCatalogKey;
      if (
        candidateObsolete &&
        candidateObsolete !== nextCatalogKey &&
        candidateObsolete !== previousCatalogKey
      ) {
        obsoleteCatalogKey = candidateObsolete;
      }
      if (wantsSortedPages) {
        nextSortedPagesKey = sortedPagesKey(listId, generation);
        shouldBuildSortedPages = true;
      }
      previousSortedPagesKey =
        current.manifest?.sortedPagesKey &&
        current.manifest.sortedPagesKey !== nextSortedPagesKey
          ? current.manifest.sortedPagesKey
          : undefined;
      const candidateObsoleteSorted = current.manifest?.previousSortedPagesKey;
      if (
        candidateObsoleteSorted &&
        candidateObsoleteSorted !== nextSortedPagesKey &&
        candidateObsoleteSorted !== previousSortedPagesKey
      ) {
        obsoleteSortedPagesKey = candidateObsoleteSorted;
      }
    }

    const shuffleSeed = reuse
      ? current.manifest?.shuffleSeed
      : current.manifest
        ? undefined
        : options?.initialShuffleSeed;
    const old = current.manifest;
    const pagination =
      options?.onlyUpdateExisting &&
      old &&
      source?.provider === "imdb" &&
      old.source === sourceKey(source) &&
      old.metaKeys.length >= CATALOG_PAGE_SIZE &&
      !connection
        ? reuse
          ? old.pagination
          : {
              generation: old.generation,
              shuffleSeed: old.shuffleSeed,
              until: Date.now() + PAGINATION_GRACE_MS,
            }
        : undefined;
    const manifest: CacheManifest = {
      ...(pagination ? { pagination } : {}),
      ...(shuffleSeed ? { shuffleSeed } : {}),
      version: CACHE_FORMAT_VERSION,
      generation,
      cachedAt: cachedAt.toISOString(),
      ...(connection?.provider === "plex" &&
        readStartedAt && { readStartedAt: readStartedAt.toISOString() }),
      catalogKey: nextCatalogKey,
      ...(previousCatalogKey ? { previousCatalogKey } : {}),
      ...(nextSortedPagesKey ? { sortedPagesKey: nextSortedPagesKey } : {}),
      ...(previousSortedPagesKey ? { previousSortedPagesKey } : {}),
      contentHash,
      generationUploadedAt,
      metaKeys,
      ...(source ? { source: sourceKey(source) } : {}),
      ...(connection ? { connection } : {}),
      genres,
    };

    try {
      await writeJson(manifestKey(listId), manifest, {
        etag: current.etag ?? null,
      });
    } catch (error) {
      if (isPreconditionFailed(error)) {
        if (options?.createOnly) {
          if (uploaded)
            await deleteObsoleteGeneration(listId, uploaded.catalogKey);
          if (isNewCatalog(listId)) manifestMemoryCache.delete(listId);
          pageMetas.delete(listId);
          return null;
        }
        if (attempt < MAX_MANIFEST_WRITE_ATTEMPTS) continue;
        if (uploaded) {
          await deleteObsoleteGeneration(listId, uploaded.catalogKey);
        }
      }
      throw error;
    }

    catalogMemoryCache.set(nextCatalogKey, catalog, {
      weight: catalogJson.length,
    });
    setMemoryManifest(listId, manifest);

    if (
      uploaded &&
      uploaded.catalogKey !== manifest.catalogKey &&
      uploaded.catalogKey !== manifest.previousCatalogKey
    ) {
      await deleteObsoleteGeneration(listId, uploaded.catalogKey);
    }
    if (
      obsoleteCatalogKey &&
      obsoleteCatalogKey !== manifest.catalogKey &&
      obsoleteCatalogKey !== manifest.previousCatalogKey
    ) {
      await deleteObsoleteGeneration(listId, obsoleteCatalogKey);
    }
    if (
      obsoleteSortedPagesKey &&
      obsoleteSortedPagesKey !== manifest.sortedPagesKey &&
      obsoleteSortedPagesKey !== manifest.previousSortedPagesKey
    ) {
      await deleteObsoleteSortedPages(listId, obsoleteSortedPagesKey);
    }
    if (shouldBuildSortedPages && nextSortedPagesKey) {
      void scheduleSortedPagesWrite(
        listId,
        generation,
        nextSortedPagesKey,
        catalog.metas,
        shuffleSeed,
      );
    }

    return shuffleSeed ?? generation;
  }
}

export async function findCachedMeta(
  listId: string,
  type: string,
  id: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
) {
  const target = `${type}:${id}`;
  try {
    const manifest = await readManifest(listId, true);
    if (!manifest && source && isNewCatalog(listId)) {
      const page = pageMetas.get(listId);
      return page?.source === sourceKey(source)
        ? (page.metas.find((item) => item.type === type && item.id === id) ??
            null)
        : null;
    }
    if (
      !manifest ||
      !hasSortedKey(manifest.metaKeys, target) ||
      !(await servesSource(listId, manifest, source, authorizations))
    )
      return null;
    const current = await readCatalogWithManifestRefresh(listId, manifest);
    if (
      !current ||
      (current.manifest !== manifest &&
        (!hasSortedKey(current.manifest.metaKeys, target) ||
          !(await servesSource(
            listId,
            current.manifest,
            source,
            authorizations,
          ))))
    ) {
      return null;
    }
    return (
      current.catalog.metas.find(
        (item) => item.type === type && item.id === id,
      ) ?? null
    );
  } catch (error) {
    console.error(`Failed to read the R2 cache of ${listId}:`, error);
    return null;
  }
}

export async function deleteCachedList(listId: string) {
  await removeCachedList(listId);
}

async function removeCachedList(listId: string, checked?: ManifestRead) {
  for (const listener of deleteListeners) listener(listId);
  abortSortedPagesWrite(listId);
  clearSortedPagesRepairTracking(listId);
  await clearFirstPages(listId).catch(() =>
    console.warn("Could not clear prepared pages"),
  );
  let current: ManifestRead;
  try {
    current = checked ?? (await readManifestFromR2(listId));
  } catch (error) {
    console.error(
      `Failed to read R2 manifest before deleting ${listId}:`,
      error,
    );
    throw error;
  }

  if (!current.manifest) {
    setMemoryManifest(listId, null);
    if (current.etag) return;
    try {
      await writeJson(
        manifestKey(listId),
        {
          version: CACHE_FORMAT_VERSION,
          deleted: true,
          deletedAt: new Date().toISOString(),
        },
        { etag: null },
      );
      return;
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
      current = await readManifestFromR2(listId);
      if (!current.manifest) return;
    }
  }
  if (!current.etag) {
    throw new Error(`R2 manifest for ${listId} is missing an ETag`);
  }

  try {
    await writeJson(
      manifestKey(listId),
      {
        version: CACHE_FORMAT_VERSION,
        deleted: true,
        deletedAt: new Date().toISOString(),
      },
      { etag: current.etag },
    );
  } catch (error) {
    if (isPreconditionFailed(error)) return false;
    throw error;
  }

  cacheDeletedManifest(listId, current.manifest.generation);
  abortSortedPagesWrite(listId);

  await getR2Client().send(
    new DeleteObjectCommand({
      Bucket: getR2Bucket(),
      Key: current.manifest.catalogKey,
    }),
  );
  catalogMemoryCache.delete(current.manifest.catalogKey);

  if (
    current.manifest.previousCatalogKey &&
    current.manifest.previousCatalogKey !== current.manifest.catalogKey
  ) {
    await deleteObsoleteGeneration(listId, current.manifest.previousCatalogKey);
  }
  if (current.manifest.sortedPagesKey) {
    await deleteObsoleteSortedPages(listId, current.manifest.sortedPagesKey);
  }
  if (
    current.manifest.previousSortedPagesKey &&
    current.manifest.previousSortedPagesKey !== current.manifest.sortedPagesKey
  ) {
    await deleteObsoleteSortedPages(
      listId,
      current.manifest.previousSortedPagesKey,
    );
  }
  return true;
}

/**
 * Make the next catalog request refetch this List (after an Action changed
 * it on the Provider), while keeping the cached items as a fallback.
 */
export async function markCachedListStale(listId: string) {
  const staleAt = new Date(0).toISOString();
  for (let attempt = 1; ; attempt++) {
    const current = await readManifestFromR2(listId);
    if (!current.manifest) {
      manifestMemoryCache.delete(listId);
      invalidateInFlightManifestRead(listId);
      await clearFirstPages(listId);
      return;
    }
    if (!current.etag) {
      throw new Error(`R2 manifest for ${listId} is missing an ETag`);
    }
    if (current.manifest.cachedAt === staleAt) {
      const entry = manifestMemoryCache.get(listId);
      if (
        !entry?.value ||
        entry.value.generation === current.manifest.generation
      ) {
        setMemoryManifest(listId, current.manifest);
      }
      return;
    }
    const stale: CacheManifest = {
      ...current.manifest,
      cachedAt: staleAt,
    };
    const entryBefore = manifestMemoryCache.get(listId);
    try {
      await writeJson(manifestKey(listId), stale, { etag: current.etag });
    } catch (error) {
      if (
        isPreconditionFailed(error) &&
        attempt < MAX_MANIFEST_WRITE_ATTEMPTS
      ) {
        continue;
      }
      throw error;
    }
    const entryAfter = manifestMemoryCache.get(listId);
    if (
      entryAfter === entryBefore ||
      (entryAfter?.value &&
        entryAfter.value.generation === current.manifest.generation &&
        entryAfter.value.cachedAt === current.manifest.cachedAt)
    ) {
      setMemoryManifest(listId, stale);
    } else {
      invalidateInFlightManifestRead(listId);
    }
    return;
  }
}

/**
 * Forget the manifests and catalogs that this instance keeps in memory, so
 * the next read goes to R2 like the first read of a new instance.
 */
export function forgetMemoryCache() {
  for (const inFlight of inFlightManifestReads.values()) {
    inFlight.invalidate();
  }
  inFlightManifestReads.clear();
  manifestMemoryCache.clear();
  catalogMemoryCache.clear();
  sortedPagesMemoryCache.clear();
  pageMetas.clear();
  inFlightCatalogReads.clear();
  inFlightSortedPagesReads.clear();
  missingSortedPages.clear();
  attemptedSortedPagesRepairs.clear();
}
