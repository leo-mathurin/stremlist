import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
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
import { deleteShared, readShared, writeShared } from "../lib/shared-cache";
import { supabase } from "../lib/supabase";
import { LruCache } from "../lib/lru";
import type { DigitalRelease } from "../titles/digital-release";
import { getR2Bucket, getR2Client } from "../lib/r2";
import { isNotFound, isPreconditionFailed, writeJson } from "../lib/r2-json";
import {
  connectionIdentitySchema,
  isCurrentConnection,
} from "./connection-identity";
import type {
  ConnectionIdentity,
  KnownAuthorizations,
} from "./connection-identity";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const CACHE_FORMAT_VERSION = 1;
const MEMORY_CACHE_TTL_MS = 60_000;
const MEMORY_CACHE_MAX_ENTRIES = 100;
const MANIFEST_MEMORY_MAX_ENTRIES = 2_000;
const MANIFEST_MEMORY_MAX_WEIGHT = 16 * 1024 * 1024;
const CATALOG_MEMORY_MAX_WEIGHT = 24 * 1024 * 1024;
const ESTIMATED_META_BYTES = 1_200;
/**
 * Reuse an unchanged catalog blob for at most one day. The 30-day R2 lifecycle
 * rule (`expire-inactive-cache`) counts from the upload, so a short window
 * keeps the blob alive at least 29 days after the last refresh, close to the
 * manifest that points to it.
 */
export const GENERATION_MAX_REUSE_AGE_MS = 24 * 60 * 60_000;
const SHARED_CATALOG_TTL_MS = GENERATION_MAX_REUSE_AGE_MS;
const MAX_MANIFEST_WRITE_ATTEMPTS = 4;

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

function isStringArray(value: unknown) {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function isOptionalString(value: unknown) {
  return value === undefined || typeof value === "string";
}

function isValidCatalogMeta(value: unknown) {
  if (typeof value !== "object" || value === null) return false;
  if (
    !("id" in value && typeof value.id === "string") ||
    !("name" in value && typeof value.name === "string") ||
    !("type" in value && (value.type === "movie" || value.type === "series")) ||
    !("description" in value && typeof value.description === "string") ||
    !(
      "poster" in value &&
      (value.poster === null || typeof value.poster === "string")
    ) ||
    !(
      "posterShape" in value &&
      (value.posterShape === "poster" ||
        value.posterShape === "square" ||
        value.posterShape === "landscape")
    ) ||
    !("genres" in value && isStringArray(value.genres))
  ) {
    return false;
  }
  if (
    ("imdbRating" in value && !isOptionalString(value.imdbRating)) ||
    ("releaseInfo" in value && !isOptionalString(value.releaseInfo)) ||
    ("runtime" in value && !isOptionalString(value.runtime)) ||
    ("released" in value && !isOptionalString(value.released)) ||
    ("addedAt" in value && !isOptionalString(value.addedAt)) ||
    ("latestEpisodeAt" in value && !isOptionalString(value.latestEpisodeAt)) ||
    ("enrichedAt" in value && !isOptionalString(value.enrichedAt)) ||
    ("digitalReleased" in value && !isOptionalString(value.digitalReleased)) ||
    ("digitalCheckedAt" in value && !isOptionalString(value.digitalCheckedAt))
  ) {
    return false;
  }
  if (
    "director" in value &&
    value.director !== undefined &&
    !isStringArray(value.director)
  ) {
    return false;
  }
  if (
    "cast" in value &&
    value.cast !== undefined &&
    !isStringArray(value.cast)
  ) {
    return false;
  }
  if (
    "nextEpisodeRuntimeMinutes" in value &&
    value.nextEpisodeRuntimeMinutes !== undefined &&
    (typeof value.nextEpisodeRuntimeMinutes !== "number" ||
      !Number.isInteger(value.nextEpisodeRuntimeMinutes) ||
      value.nextEpisodeRuntimeMinutes <= 0)
  ) {
    return false;
  }
  return true;
}

const catalogObjectSchema = z.object({
  version: z.literal(CACHE_FORMAT_VERSION),
  metas: z.array(z.custom<SourceMeta>(isValidCatalogMeta)),
});

type CatalogObject = z.infer<typeof catalogObjectSchema>;

const cacheManifestSchema = z.object({
  version: z.literal(CACHE_FORMAT_VERSION),
  generation: z.guid(),
  cachedAt: z.iso.datetime(),
  readStartedAt: z.iso.datetime().optional(),
  catalogKey: z.string(),
  previousCatalogKey: z.string().optional(),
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

type CacheManifest = z.infer<typeof cacheManifestSchema>;

const sharedManifestSchema = z.object({
  readAt: z.number(),
  manifest: cacheManifestSchema.nullable(),
});

const sharedCatalogSchema = z.object({
  catalogKey: z.string(),
  gzip: z.string(),
});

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
  data: SourceCatalogData;
  cachedAt: Date;
  generation: string;
}

interface MemoryManifestEntry {
  value: CacheManifest | null;
  missing?: boolean;
}

const manifestMemoryCache = new LruCache<string, MemoryManifestEntry>({
  maxEntries: MANIFEST_MEMORY_MAX_ENTRIES,
  maxWeight: MANIFEST_MEMORY_MAX_WEIGHT,
  ttlMs: MEMORY_CACHE_TTL_MS,
});
const catalogMemoryCache = new LruCache<string, CatalogObject>({
  maxEntries: MEMORY_CACHE_MAX_ENTRIES,
  maxWeight: CATALOG_MEMORY_MAX_WEIGHT,
  ttlMs: MEMORY_CACHE_TTL_MS,
});
const pageMetas = new LruCache<string, { source: string; metas: SourceMeta[] }>(
  {
    maxEntries: 256,
    maxWeight: 8 * 1024 * 1024,
    ttlMs: MEMORY_CACHE_TTL_MS,
  },
);

/** Keep first-page metas in memory until deferred R2 publication finishes. */
export function rememberPageMetas(
  listId: string,
  source: CacheSource,
  metas: SourceMeta[],
) {
  if (metas.length === 0) return;
  pageMetas.set(
    listId,
    { source: sourceKey(source), metas },
    { weight: Math.max(1, metas.length * ESTIMATED_META_BYTES) },
  );
}
interface InFlightManifestRead {
  promise: Promise<CacheManifest | null>;
  invalidate: () => void;
}
const inFlightManifestReads = new Map<string, InFlightManifestRead>();
const inFlightCatalogReads = new Map<string, Promise<CatalogObject | null>>();

type DeleteListener = (listId: string) => void;
const deleteListeners = new Set<DeleteListener>();

/** Subscribe to cache deletions (used to cancel in-flight background refreshes). */
export function onCachedListDeleted(listener: DeleteListener) {
  deleteListeners.add(listener);
  return () => {
    deleteListeners.delete(listener);
  };
}

function manifestKey(listId: string) {
  return `watchlists/${listId}/manifest.json`;
}

function catalogKey(listId: string, generation: string) {
  return `watchlists/${listId}/generations/${generation}.json.gz`;
}

function metaKey(meta: Pick<StremioMeta, "id" | "type">) {
  return `${meta.type}:${meta.id}`;
}

function getMemoryManifest(listId: string) {
  return manifestMemoryCache.get(listId)?.value;
}

function invalidateInFlightManifestRead(listId: string) {
  const inFlight = inFlightManifestReads.get(listId);
  if (!inFlight) return;
  inFlight.invalidate();
  inFlightManifestReads.delete(listId);
}

/** True when the last R2 manifest read found no object (not a deleted marker). */
export function isNewCatalog(listId: string) {
  return manifestMemoryCache.get(listId)?.missing === true;
}

function manifestWeight(value: CacheManifest | null) {
  return value ? value.metaKeys.length * 48 + 512 : 64;
}

function setMemoryManifest(
  listId: string,
  value: CacheManifest | null,
  missing = false,
  ttlMs = MEMORY_CACHE_TTL_MS,
) {
  invalidateInFlightManifestRead(listId);
  manifestMemoryCache.set(
    listId,
    { value, missing },
    { weight: manifestWeight(value), ttlMs },
  );
}

async function shareManifest(
  listId: string,
  manifest: CacheManifest | null,
  readAt = Date.now(),
) {
  await writeShared(
    manifestKey(listId),
    { readAt, manifest },
    { ttlMs: MEMORY_CACHE_TTL_MS, length: manifestWeight(manifest) },
  );
}

async function readSharedManifest(listId: string) {
  const parsed = sharedManifestSchema.safeParse(
    await readShared(manifestKey(listId)),
  );
  if (!parsed.success) return null;
  const { manifest, readAt } = parsed.data;
  const ttlMs = MEMORY_CACHE_TTL_MS - Math.max(0, Date.now() - readAt);
  if (
    ttlMs <= 0 ||
    (manifest &&
      manifest.catalogKey !== catalogKey(listId, manifest.generation))
  ) {
    return null;
  }
  return { manifest, ttlMs };
}

async function readSharedCatalog(key: string) {
  const parsed = sharedCatalogSchema.safeParse(await readShared(key));
  if (!parsed.success || parsed.data.catalogKey !== key) return null;
  try {
    return await parseCatalog(Buffer.from(parsed.data.gzip, "base64"));
  } catch (error) {
    console.error(`Invalid shared catalog ${key}:`, error);
    return null;
  }
}

function shareCatalog(key: string, compressed: Buffer) {
  scheduleBackgroundTask(() => {
    const gzip = compressed.toString("base64");
    return writeShared(
      key,
      { catalogKey: key, gzip },
      { ttlMs: SHARED_CATALOG_TTL_MS, length: gzip.length },
    );
  });
}

async function parseCatalog(compressed: Buffer) {
  const text = (await gunzipAsync(compressed)).toString("utf8");
  return {
    catalog: catalogObjectSchema.parse(JSON.parse(text)),
    weight: text.length,
  };
}

function cacheDeletedManifest(listId: string, deletedGeneration: string) {
  const entry = manifestMemoryCache.get(listId);
  if (entry?.value && entry.value.generation !== deletedGeneration) return;
  setMemoryManifest(listId, null);
}

function evictManifestGeneration(listId: string, staleGeneration: string) {
  const entry = manifestMemoryCache.get(listId);
  if (entry?.value && entry.value.generation !== staleGeneration) return;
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

async function readManifest(
  listId: string,
  { fromR2 = false }: { fromR2?: boolean } = {},
) {
  const cached = getMemoryManifest(listId);
  if (cached !== undefined) return cached;

  const existing = inFlightManifestReads.get(listId);
  if (existing) return existing.promise;

  let stale = false;
  const invalidate = () => {
    stale = true;
  };
  const promise = (async () => {
    const shared = fromR2 ? null : await readSharedManifest(listId);
    const readAt = Date.now();
    const { manifest, etag } = shared
      ? { manifest: shared.manifest, etag: undefined }
      : await readManifestFromR2(listId);
    if (stale) {
      const concurrentValue = getMemoryManifest(listId);
      if (concurrentValue !== undefined) return concurrentValue;
      return manifest;
    }
    if (inFlightManifestReads.get(listId)?.invalidate === invalidate) {
      inFlightManifestReads.delete(listId);
    }
    if (shared) {
      setMemoryManifest(listId, manifest, false, shared.ttlMs);
      return manifest;
    }
    setMemoryManifest(listId, manifest, !manifest && !etag);
    if (manifest) {
      scheduleBackgroundTask(() => shareManifest(listId, manifest, readAt));
    }
    return manifest;
  })().finally(() => {
    if (inFlightManifestReads.get(listId)?.invalidate === invalidate) {
      inFlightManifestReads.delete(listId);
    }
  });
  inFlightManifestReads.set(listId, { promise, invalidate });
  return promise;
}

/**
 * Start reading a manifest that the request will probably need. The later read
 * joins it, and applies every access check itself.
 */
export function prefetchManifest(listId: string) {
  readManifest(listId).catch(() => {});
}

async function readCatalog(manifest: CacheManifest) {
  const cached = catalogMemoryCache.get(manifest.catalogKey);
  if (cached) return cached;

  const existing = inFlightCatalogReads.get(manifest.catalogKey);
  if (existing) return existing;

  const pending = (async () => {
    try {
      const shared = await readSharedCatalog(manifest.catalogKey);
      if (shared) {
        catalogMemoryCache.set(manifest.catalogKey, shared.catalog, {
          weight: shared.weight,
        });
        return shared.catalog;
      }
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
      const { catalog, weight } = await parseCatalog(compressed);
      catalogMemoryCache.set(manifest.catalogKey, catalog, { weight });
      shareCatalog(manifest.catalogKey, compressed);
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

async function readCatalogWithManifestRefresh(
  listId: string,
  manifest: CacheManifest,
) {
  const catalog = await readCatalog(manifest);
  if (catalog) return { manifest, catalog } satisfies CatalogRead;

  evictManifestGeneration(listId, manifest.generation);
  const refreshedManifest = await readManifest(listId, { fromR2: true });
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
 * Manifest metadata for cache freshness/SWR decisions without downloading the
 * catalog blob.
 */
export async function getCachedListMeta(
  listId: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
) {
  try {
    const manifest = await readManifest(listId);
    if (
      !manifest ||
      !(await servesSource(listId, manifest, source, authorizations))
    ) {
      return null;
    }
    return {
      cachedAt: new Date(manifest.cachedAt),
      hasConnection: manifest.connection !== undefined,
      metaCount: manifest.metaKeys.length,
    };
  } catch (error) {
    console.error(`Failed to read R2 cache meta for ${listId}:`, error);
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
) {
  try {
    const manifest = await readManifest(listId);
    if (!manifest) return null;

    const current = await readCatalogWithManifestRefresh(listId, manifest);
    if (
      !current ||
      current.catalog.metas.length === 0 ||
      !(await servesSource(listId, current.manifest, source, authorizations))
    ) {
      return null;
    }

    return {
      data: { metas: current.catalog.metas },
      cachedAt: new Date(current.manifest.cachedAt),
      generation: current.manifest.generation,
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
  await deleteShared(key);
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

export interface WriteCachedListOptions {
  /**
   * Only overwrite an existing public manifest for the same source; never
   * resurrect a deleted list or clobber a different source/connection.
   */
  onlyUpdateExisting?: boolean;
  /**
   * Only create a manifest when no manifest or deletion marker exists in R2;
   * prevents a deferred write from resurrecting a deleted list or clobbering
   * a newer generation.
   */
  createOnly?: boolean;
}

export async function writeCachedList(
  listId: string,
  listData: SourceCatalogData,
  cachedAt = new Date(),
  source?: CacheSource,
  connection?: ConnectionIdentity,
  readStartedAt?: Date,
  options?: WriteCachedListOptions,
) {
  const matchesExistingPublicSource = (manifest: CacheManifest | null) =>
    manifest !== null &&
    manifest.connection === undefined &&
    (!source ||
      manifest.source === undefined ||
      manifest.source === sourceKey(source));

  const metas = uniqueMetas(listData.metas);
  if (metas.length === 0) {
    if (options?.createOnly) {
      const current = await readManifestFromR2(listId);
      if (current.manifest !== null || current.etag !== undefined) return null;
    }
    if (options?.onlyUpdateExisting) {
      const current = await readManifestFromR2(listId);
      if (!matchesExistingPublicSource(current.manifest)) return null;
      return (await removeCachedList(listId, current)) ? randomUUID() : null;
    }
    await deleteCachedList(listId);
    return randomUUID();
  }

  const catalog: CatalogObject = {
    version: CACHE_FORMAT_VERSION,
    metas,
  };
  const catalogJson = JSON.stringify(catalog);
  const contentHash = contentHashOf(catalogJson);
  const metaKeys = catalog.metas.map(metaKey).sort();
  const genres = {
    movie: collectGenres(catalog.metas, "movie"),
    series: collectGenres(catalog.metas, "series"),
  };

  let uploaded: {
    generation: string;
    catalogKey: string;
    uploadedAt: string;
  } | null = null;

  for (let attempt = 1; ; attempt++) {
    const current: ManifestRead =
      attempt === 1 && options?.createOnly && isNewCatalog(listId)
        ? { manifest: null }
        : await readManifestFromR2(listId);
    if (
      (options?.createOnly &&
        (current.manifest !== null || current.etag !== undefined)) ||
      (options?.onlyUpdateExisting &&
        !matchesExistingPublicSource(current.manifest))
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
    } else {
      if (!uploaded) {
        const nextGeneration = randomUUID();
        const nextKey = catalogKey(listId, nextGeneration);
        const uploadedAt = new Date(now).toISOString();
        await getR2Client().send(
          new PutObjectCommand({
            Bucket: getR2Bucket(),
            Key: nextKey,
            Body: await gzipAsync(Buffer.from(catalogJson)),
            ContentType: "application/json",
            ContentEncoding: "gzip",
            CacheControl: "private, max-age=0, must-revalidate",
          }),
        );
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
    }

    const manifest: CacheManifest = {
      version: CACHE_FORMAT_VERSION,
      generation,
      cachedAt: cachedAt.toISOString(),
      ...(connection?.provider === "plex" &&
        readStartedAt && { readStartedAt: readStartedAt.toISOString() }),
      catalogKey: nextCatalogKey,
      ...(previousCatalogKey ? { previousCatalogKey } : {}),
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
          invalidateInFlightManifestRead(listId);
          if (isNewCatalog(listId)) manifestMemoryCache.delete(listId);
          pageMetas.delete(listId);
          if (uploaded) {
            await deleteObsoleteGeneration(listId, uploaded.catalogKey);
          }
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
    pageMetas.delete(listId);
    setMemoryManifest(listId, manifest);
    await shareManifest(listId, manifest);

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

    return generation;
  }
}

export async function findCachedMeta(
  listId: string,
  type: string,
  id: string,
  source?: CacheSource,
  authorizations?: KnownAuthorizations,
  onError?: () => void,
) {
  const target = `${type}:${id}`;
  try {
    const manifest = await readManifest(listId);
    if (!manifest) {
      if (
        isNewCatalog(listId) &&
        !(
          source &&
          isProviderId(source.provider) &&
          sourceRequiresConnection(source.provider, source.sourceRef)
        )
      ) {
        const staged = pageMetas.get(listId);
        if (staged && (!source || staged.source === sourceKey(source))) {
          return (
            staged.metas.find((item) => item.type === type && item.id === id) ??
            null
          );
        }
      }
      return null;
    }
    if (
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
    onError?.();
    console.error(`Failed to read the R2 cache of ${listId}:`, error);
    return null;
  }
}

export async function deleteCachedList(listId: string) {
  await removeCachedList(listId);
}

async function removeCachedList(listId: string, checked?: ManifestRead) {
  pageMetas.delete(listId);
  for (const listener of deleteListeners) listener(listId);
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
    await shareManifest(listId, null);
    if (current.etag) return false;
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
      return false;
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
      current = await readManifestFromR2(listId);
      if (!current.manifest) return false;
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
  await Promise.all([
    shareManifest(listId, null),
    deleteShared(current.manifest.catalogKey),
  ]);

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
        await shareManifest(listId, current.manifest);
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
      await shareManifest(listId, stale);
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
  pageMetas.clear();
  inFlightCatalogReads.clear();
}
