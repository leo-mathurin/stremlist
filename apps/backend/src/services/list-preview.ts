import { watchVisibility } from "./watch/visibility";
import type {
  CatalogPreview,
  CatalogPreviewResponse,
  CatalogPreviewRow,
  CatalogTitlesResponse,
  FirstTitlesPreview,
  PreviewSourceProblem,
  PreviewTitle,
  PreviewUnresolvedEntry,
} from "@stremlist/shared/catalog-preview";
import { CATALOG_TITLES_PAGE_SIZE } from "@stremlist/shared/catalog-preview";
import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import type { DisplayMode } from "@stremlist/shared/constants";
import type {
  NewTitlesSettings,
  StremioMeta,
} from "@stremlist/shared/stremio.types";
import type { ListSource } from "@stremlist/shared/list-merge";
import { listSources, sourceKey } from "@stremlist/shared/list-merge";
import { listCatalogs } from "@stremlist/shared/manifest-catalogs";
import type { ListCatalog } from "@stremlist/shared/manifest-catalogs";
import { QUEUE_STATE_MIN_MS } from "@stremlist/shared/provider-queue";
import type { ProviderId, SourceId } from "@stremlist/shared/providers";
import {
  PROVIDERS,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import { createHash } from "node:crypto";
import { LruCache } from "../lib/lru";
import { supabase } from "../lib/supabase";
import { offerFirstEntries } from "../providers/imdb";
import type { ReadQueue } from "../providers/read-priority";
import { readQueue, withReadPriority } from "../providers/read-priority";
import { getProvider, isProviderEnabled } from "../providers/registry";
import type { ConnectionAccess, SourceEntry } from "../providers/types";
import { SourceBusyError, SourceUnavailableError } from "../providers/types";
import {
  isLocalizedLanguage,
  type MetadataLanguage,
} from "@stremlist/shared/metadata-language";
import { scheduleBackgroundTask } from "../lib/background";
import { findTranslations } from "../titles/title-translations";
import { CATALOG_PAGE_SIZE } from "./catalog-pages";
import { withDigitalReleases } from "../titles/digital-release";
import { findPosters } from "../titles/title-posters";
import type { AccountAccess } from "./accounts";
import { filterCatalog, resolveCatalogSelection } from "./catalog-filters";
import { sortCatalog } from "./catalog-sort";
import { canShowFirstTitles, firstTitlesFinder } from "./first-titles";
import type { FirstTitlesFinder } from "./first-titles";
import { getDetectedMetas, selectNewTitlesCatalog } from "./detections";
import type { BuiltCatalog, SourceReadEvent } from "./lists";
import {
  buildCatalog,
  previousMetas,
  providerContext,
  savedSourceKey,
  sourceProblemReason,
} from "./lists";
import { mergeListCatalogs } from "./merged-lists";
import { imdbThumbnail } from "./posters";
import { queuedAnswer } from "./queued-answer";
import type { LookupPosterSource } from "@stremlist/shared/poster";
import { LOOKUP_POSTER_SOURCES } from "@stremlist/shared/poster";

const READING_TTL_MS = 5 * 60_000;
const UNFINISHED_READING_TTL_MS = 30_000;
const MAX_READINGS = 50;
const MAX_READINGS_WEIGHT = 16 * 1024 * 1024;
const TITLES_PER_CATALOG = 12;
const UNRESOLVED_LIMIT = 50;
const PREVIEW_WAIT_MS = 10_000;
const PREVIEW_POSTER_BUDGET_MS = 3_000;

interface PosterRequest {
  /** The posters to look up: one source, none (null), or every source. */
  posterLookup?: LookupPosterSource | null;
}

export interface PreviewRequest extends PosterRequest {
  metadataLanguage?: MetadataLanguage;
  provider: ProviderId;
  sourceRef: string;
  /** The other Source lists of a merged List (ADR 0006). */
  mergedSources?: ListSource[];
  /**
   * The Account whose Connection the read may use, or null: a new setup or a
   * Legacy alias reads public Source lists only (ADR 0001).
   */
  connectionAccountId: string | null;
  /** The resolved Account ID (private or Legacy), used for refresh cutoffs. */
  accountId?: string | null;
  sortOption: string;
  /** Absent: split, like a List saved without one. */
  displayMode?: DisplayMode;
  catalogSettings?: CatalogSettings;
  /** The place in a Provider's queue from a queued answer. */
  ticket?: string | null;
  /**
   * Ignore cached preview readings older than this epoch timestamp (ms), e.g.
   * after the Account refreshed its Lists on another server instance.
   */
  minFetchedAt?: number | null;
}

type NewTitlesPreview = Pick<
  NewTitlesSettings,
  "sortOption" | "displayMode" | "catalogSettings"
> &
  PosterRequest & { sources?: SourceId[] };

interface Reading {
  built: Promise<BuiltCatalog>;
  startedAt: number;
  fetchedAt: number;
  expiresAt: number;
  running?: boolean;
}

const readings = new LruCache<string, Reading>({
  maxEntries: MAX_READINGS,
  maxWeight: MAX_READINGS_WEIGHT,
  ttlMs: READING_TTL_MS,
});

function readingWeight(built: BuiltCatalog) {
  let weight = built.snapshot.entries.length * 200;
  for (const meta of built.data.metas) {
    weight +=
      300 +
      meta.name.length +
      meta.description.length +
      (meta.poster?.length ?? 0);
  }
  return weight;
}

/** Forget every cached read (tests). */
export function resetPreviewReadings() {
  readings.clear();
}

async function connectionScope(connection: ConnectionAccess) {
  const token = await connection.getAccessToken();
  const fingerprint = createHash("sha256")
    .update(token)
    .digest("base64url")
    .slice(0, 16);
  return `account:${connection.accountId}:${fingerprint}`;
}

function previewSourceSuffix(source: ListSource) {
  return `:${source.provider}:${source.sourceRef}`;
}

function savedReadingKey(source: ListSource, accountId: string) {
  return `saved:${accountId}${previewSourceSuffix(source)}`;
}

async function previewReadingKey(
  source: ListSource,
  connection: ConnectionAccess | null,
) {
  const scope = connection ? await connectionScope(connection) : "public";
  return `${scope}${previewSourceSuffix(source)}`;
}

function forgetPreviewReading(source: ListSource, accountId: string | null) {
  const suffix = previewSourceSuffix(source);
  if (!sourceRequiresConnection(source.provider, source.sourceRef)) {
    readings.delete(`public${suffix}`);
  }
  if (!accountId) return;
  readings.delete(savedReadingKey(source, accountId));
  const prefix = `account:${accountId}:`;
  for (const key of readings.keys()) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) {
      readings.delete(key);
    }
  }
}

async function rememberPreviewReading(
  source: ListSource,
  connection: ConnectionAccess | null,
  built: BuiltCatalog,
  finishedAt: number,
  fetchedAt: number,
) {
  if (built.snapshot.interrupted) {
    forgetPreviewReading(source, connection?.accountId ?? null);
    return;
  }
  let key: string;
  try {
    key = await previewReadingKey(source, connection);
  } catch {
    forgetPreviewReading(source, connection?.accountId ?? null);
    return;
  }
  const existing = readings.get(key);
  if (existing && existing.startedAt > finishedAt) {
    existing.fetchedAt = Math.max(existing.fetchedAt, fetchedAt);
    return;
  }
  const ttlMs = built.deferred > 0 ? UNFINISHED_READING_TTL_MS : READING_TTL_MS;
  const reading: Reading = {
    built: Promise.resolve(built),
    startedAt: finishedAt,
    fetchedAt,
    expiresAt: Date.now() + ttlMs,
  };
  readings.set(key, reading, {
    weight: readingWeight(built),
    ttlMs,
  });
}

/**
 * Update or evict cached preview readings after a manual refresh finishes,
 * stamping warmed readings with `completedAt` so this instance reuses them.
 */
export async function applyManualRefreshToPreviews(
  events: SourceReadEvent[],
  completedAt: number,
) {
  await Promise.all(
    events.map(async (event) => {
      if (event.kind === "built") {
        await rememberPreviewReading(
          event.source,
          event.connection,
          event.built,
          event.finishedAt,
          completedAt,
        );
      } else {
        forgetPreviewReading(event.source, event.accountId);
      }
    }),
  );
}

async function loadSourceAttemptTimes(
  accountId: string,
  sources: ListSource[],
) {
  const result = new Map<string, number>();
  try {
    const { data: lists, error: listsError } = await supabase
      .from("lists")
      .select("id")
      .eq("account_id", accountId);
    if (listsError || !lists?.length) return result;
    const providers = [...new Set(sources.map((source) => source.provider))];
    const sourceRefs = [...new Set(sources.map((source) => source.sourceRef))];
    const { data: rows, error: statusError } = await supabase
      .from("list_sync_status")
      .select("provider, source_ref, last_attempt_at")
      .in(
        "list_id",
        lists.map((list) => list.id),
      )
      .in("provider", providers)
      .in("source_ref", sourceRefs);
    if (statusError || !rows) return result;
    for (const row of rows) {
      const time = Date.parse(row.last_attempt_at);
      if (!Number.isFinite(time)) continue;
      const key = `${row.provider}:${row.source_ref}`;
      const previous = result.get(key);
      if (previous === undefined || time > previous) {
        result.set(key, time);
      }
    }
  } catch {
    return result;
  }
  return result;
}

async function readSource(
  request: ListSource & {
    connectionAccountId: string | null;
    minFetchedAt: number | null;
    getAttemptAt: () => Promise<number | null>;
  },
  queue: ReadQueue,
  firstTitles?: FirstTitlesFinder,
) {
  if (PROVIDERS[request.provider].availability !== "available") {
    throw new SourceUnavailableError(
      "coming_soon",
      `${request.provider} is not available yet`,
    );
  }
  if (!isProviderEnabled(request.provider)) {
    throw new SourceUnavailableError(
      "disabled",
      `${request.provider} is turned off`,
    );
  }
  const { connection, connectionError } = await providerContext(
    request,
    request.connectionAccountId,
  );
  try {
    return await sharedPreview(
      request,
      queue,
      connection,
      request.minFetchedAt,
      request.getAttemptAt,
      firstTitles,
    );
  } catch (error) {
    throw connectionError ?? error;
  }
}

/**
 * Start the read of a public Source list, so that the preview which follows
 * joins it. A failed read is forgotten, and the preview asks again.
 */
export async function warmPreview({ provider, sourceRef }: ListSource) {
  await readSource(
    {
      provider,
      sourceRef,
      connectionAccountId: null,
      minFetchedAt: null,
      getAttemptAt: () => Promise.resolve(null),
    },
    readQueue({ maxWaitMs: PREVIEW_WAIT_MS }),
  ).catch(() => undefined);
}

async function sharedPreview(
  request: ListSource & { connectionAccountId: string | null },
  queue: ReadQueue,
  connection: ConnectionAccess | null,
  minFetchedAt: number | null = null,
  getAttemptAt: () => Promise<number | null> = () => Promise.resolve(null),
  firstTitles?: FirstTitlesFinder,
) {
  const { provider, sourceRef, connectionAccountId } = request;
  const sharedKey = await previewReadingKey(request, connection);
  const savedKey =
    connection || !connectionAccountId
      ? null
      : savedReadingKey(request, connectionAccountId);
  const latest = () => {
    const shared = readings.get(sharedKey);
    const saved = savedKey ? readings.get(savedKey) : undefined;
    return saved && saved.fetchedAt >= (shared?.fetchedAt ?? 0)
      ? saved
      : shared;
  };

  const adapter = getProvider(provider);
  const join = (reading: Reading) => {
    if (reading.running && firstTitles && provider === "imdb") {
      void offerFirstEntries(sourceRef, {
        onFirstEntries: (entries, end) =>
          firstTitles.offer(adapter, entries, end),
        firstEnd: firstTitles.end,
      });
    }
    return reading.built;
  };

  let cached = latest();
  let cutoff = minFetchedAt;
  if (cached && (cutoff === null || cached.fetchedAt >= cutoff)) {
    const attemptAt = await getAttemptAt();
    if (attemptAt !== null && (cutoff === null || attemptAt > cutoff)) {
      cutoff = attemptAt;
    }
    cached = latest();
  }
  const isStale = (reading: Reading) =>
    cutoff !== null && reading.fetchedAt < cutoff;
  if (cached && !isStale(cached)) return join(cached);
  const cacheKey =
    connectionAccountId && provider !== "imdb"
      ? await savedSourceKey(connectionAccountId, { provider, sourceRef })
      : undefined;
  cached = latest();
  if (cached && !isStale(cached)) return join(cached);
  const stale = cached !== undefined;
  const key = cacheKey && savedKey ? savedKey : sharedKey;

  const built = withReadPriority(
    "interactive",
    () =>
      buildCatalog(
        adapter,
        {
          provider,
          sourceRef,
          firstTitles,
          savedMetas: cacheKey
            ? previousMetas({ provider, sourceRef, cacheKey })
            : undefined,
        },
        {
          connection,
          ...(stale ? { forceRefresh: true } : {}),
          ...(cutoff !== null ? { minFetchedAt: cutoff } : {}),
        },
      ),
    queue,
  );
  const now = Date.now();
  const reading: Reading = {
    built,
    startedAt: now,
    fetchedAt: Math.max(now, cutoff ?? 0),
    expiresAt: now + READING_TTL_MS,
    running: true,
  };
  readings.set(key, reading, { ttlMs: READING_TTL_MS });
  built.then(
    (result) => {
      reading.running = false;
      if (readings.get(key) !== reading) return;
      if (result.deferred > 0) {
        reading.expiresAt = Math.min(
          reading.expiresAt,
          Date.now() + UNFINISHED_READING_TTL_MS,
        );
      }
      readings.set(key, reading, {
        weight: readingWeight(result),
        ttlMs: reading.expiresAt - Date.now(),
      });
    },
    () => {
      if (readings.get(key) === reading) readings.delete(key);
    },
  );
  return built;
}

function entryUrl(entry: SourceEntry) {
  if (entry.sourceUrl) return entry.sourceUrl;
  const ids = entry.externalIds;
  if (ids?.justwatchPath)
    return `https://www.justwatch.com${ids.justwatchPath}`;
  if (ids?.tmdb) {
    return `https://www.themoviedb.org/${ids.tmdb.type === "series" ? "tv" : "movie"}/${ids.tmdb.id}`;
  }
  return null;
}

export function previewPoster(poster: string | null) {
  return imdbThumbnail(poster, 240);
}

export function toUnresolvedEntry(entry: SourceEntry) {
  return {
    title: entry.title ?? entry.originalTitle ?? null,
    year: entry.year ?? null,
    type: entry.type ?? entry.externalIds?.tmdb?.type ?? null,
    url: entryUrl(entry),
  } satisfies PreviewUnresolvedEntry;
}

async function previewMetas(request: PreviewRequest, read: BuiltCatalog[]) {
  const metas = read.map((built) => built.data.metas);
  return mergeListCatalogs(
    request,
    request.catalogSettings?.hideUnreleased === "digital"
      ? await Promise.all(
          metas.map((source) => withDigitalReleases(source, () => undefined)),
        )
      : metas,
  );
}

function catalogMetas(
  request: PreviewRequest,
  metas: StremioMeta[],
  { type, preset }: ListCatalog,
) {
  const selection = resolveCatalogSelection(
    request.sortOption,
    request.catalogSettings,
    null,
    preset ?? undefined,
  );
  const generation = `preview:${listSources(request).map(sourceKey).join(",")}`;
  return filterCatalog(
    sortCatalog(metas, selection.sort, generation).filter(
      (meta) => type === "mixed" || meta.type === type,
    ),
    selection.filters,
  );
}

function toPreviewTitle(meta: StremioMeta) {
  const title: PreviewTitle = {
    id: meta.id,
    type: meta.type,
    name: meta.name,
    poster: previewPoster(meta.poster),
    releaseInfo: meta.releaseInfo ?? null,
  };
  return title;
}

async function addPosters(
  titles: PreviewTitle[],
  { posterLookup }: PosterRequest,
) {
  const sources =
    posterLookup === undefined
      ? LOOKUP_POSTER_SOURCES
      : posterLookup
        ? [posterLookup]
        : [];
  await Promise.all(
    sources.map(async (source) => {
      const posters = await findPosters(source, titles, {
        budgetMs: PREVIEW_POSTER_BUDGET_MS,
        size: "preview",
      });
      for (const title of titles) {
        title[`${source}Poster`] = posters.get(title.id) ?? null;
      }
    }),
  );
}

function countTypes(items: StremioMeta[]) {
  const movie = items.filter((item) => item.type === "movie").length;
  return { movie, series: items.length - movie };
}

async function presentPreview(
  viewer: string | null,
  settings: Pick<
    PreviewRequest,
    "displayMode" | "catalogSettings" | "metadataLanguage" | "posterLookup"
  >,
  metas: StremioMeta[],
  matchingMetas: (catalog: ListCatalog) => StremioMeta[],
  read: BuiltCatalog[] = [],
  sourceProblems: PreviewSourceProblem[] = [],
) {
  const unresolvedEntries = read.flatMap((built) => built.unresolvedEntries);

  const language = settings.metadataLanguage;
  const pages: StremioMeta[][] = [];
  const selected = listCatalogs(settings).map((catalog) => ({
    catalog,
    items: matchingMetas(catalog),
  }));
  const main = selected.flatMap(({ catalog, items }) =>
    catalog.preset ? [] : items,
  );
  const { hidden, status, missingSources } = await watchVisibility(
    viewer,
    settings.catalogSettings?.hideWatched,
    main,
  );
  const catalogs: CatalogPreviewRow[] = selected.map(({ catalog, items }) => {
    const matching = items.filter((t) => !hidden.has(t.id));
    if (language && !catalog.preset && matching.length)
      pages.push(matching.slice(0, CATALOG_PAGE_SIZE));
    return {
      ...catalog,
      ...(catalog.type === "mixed" ? { typeCounts: countTypes(matching) } : {}),
      total: matching.length,
      titles: matching.slice(0, TITLES_PER_CATALOG).map(toPreviewTitle),
    };
  });
  await addPosters(
    catalogs.flatMap((row) => row.titles),
    settings,
  );
  if (
    language &&
    isLocalizedLanguage(language) &&
    !sourceProblems.length &&
    pages.length
  ) {
    const titles = [
      ...pages.flatMap((page) => page.slice(0, TITLES_PER_CATALOG)),
      ...pages.flatMap((page) => page.slice(TITLES_PER_CATALOG)),
    ];
    scheduleBackgroundTask(() =>
      withReadPriority("background", () =>
        findTranslations(language, titles, {
          budgetMs: Infinity,
          previewLimit: TITLES_PER_CATALOG * pages.length,
        }),
      ),
    );
  }

  return {
    ok: true,
    ...(settings.catalogSettings?.hideWatched
      ? {
          watched: {
            status,
            missingSources,
            count: hidden.size,
            examples: main
              .filter((t) => hidden.has(t.id))
              .slice(0, 20)
              .map(toPreviewTitle),
          },
        }
      : {}),
    titleCount: metas.length,
    typeCounts: countTypes(metas),
    catalogs,
    unresolved: {
      count: unresolvedEntries.length,
      notCheckedYet: read.reduce((sum, built) => sum + built.deferred, 0),
      entries: unresolvedEntries
        .slice(0, UNRESOLVED_LIMIT)
        .map(toUnresolvedEntry),
    },
    withoutDetails: read.reduce((sum, built) => sum + built.withoutMetadata, 0),
    ...(sourceProblems.length > 0 ? { sourceProblems } : {}),
  } satisfies CatalogPreview;
}

type SourceReads =
  | { ok: true; read: BuiltCatalog[]; problems: PreviewSourceProblem[] }
  | { ok: false; answer: Exclude<CatalogPreviewResponse, CatalogPreview> };

async function readPreviewSources(
  request: PreviewRequest,
  firstTitles?: FirstTitlesFinder,
) {
  const sources = listSources(request);
  const queue = readQueue({
    maxWaitMs: PREVIEW_WAIT_MS,
    answerAtMs: QUEUE_STATE_MIN_MS,
    ticket: request.ticket ?? null,
  });
  const accountId = request.accountId ?? request.connectionAccountId;
  let attempts: Promise<ReadonlyMap<string, number>> | null = null;
  const attemptAtOf = (source: ListSource) => {
    if (!accountId) return Promise.resolve(null);
    attempts ??= loadSourceAttemptTimes(accountId, sources);
    return attempts.then((map) => map.get(sourceKey(source)) ?? null);
  };
  const results = await Promise.allSettled(
    sources.map((source) =>
      readSource(
        {
          ...source,
          connectionAccountId: request.connectionAccountId,
          minFetchedAt: request.minFetchedAt ?? null,
          getAttemptAt: () => attemptAtOf(source),
        },
        queue,
        firstTitles,
      ),
    ),
  );
  const busy = results.flatMap((result, index) =>
    result.status === "rejected" && result.reason instanceof SourceBusyError
      ? [{ error: result.reason, provider: sources[index].provider }]
      : [],
  );
  if (busy.length > 0) {
    const longest = busy.reduce((a, b) =>
      b.error.waitMs > a.error.waitMs ? b : a,
    );
    return {
      ok: false,
      answer: {
        ...queuedAnswer(longest.error, longest.provider),
        ticket: longest.error.ticket ?? queue.ticket,
      },
    } satisfies SourceReads;
  }
  const read: BuiltCatalog[] = [];
  const problems: PreviewSourceProblem[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      read.push(result.value);
      return;
    }
    const { provider, sourceRef } = sources[index];
    const reason = sourceProblemReason(result.reason);
    if (reason === "unavailable") {
      console.error(
        `Previewing ${provider} ${sourceRef} failed:`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      );
    }
    problems.push({ provider, sourceRef, reason });
  });

  if (read.length === 0) {
    const [first] = problems;
    return {
      ok: false,
      answer: {
        ok: false,
        reason: first.reason,
        ...(sources.length > 1
          ? { source: { provider: first.provider, sourceRef: first.sourceRef } }
          : {}),
      },
    } satisfies SourceReads;
  }
  return { ok: true, read, problems } satisfies SourceReads;
}

/**
 * Preview a List before it is saved: read its Source lists like a catalog
 * request would, but write no Catalog cache (see `readPreviewSources` for
 * the answers that are not a preview). `onFirstTitles` gets the first Titles
 * of a List in its own order as soon as they are known, often long before
 * the whole list is.
 */
export async function previewList(
  request: PreviewRequest,
  onFirstTitles?: (first: FirstTitlesPreview) => void,
) {
  const reads = await readPreviewSources(
    request,
    onFirstTitles && canShowFirstTitles(request)
      ? firstTitlesFinder(request, TITLES_PER_CATALOG, (rows) => {
          onFirstTitles({
            partial: true,
            catalogs: rows.map((row) => ({
              ...row,
              titles: row.titles.map(toPreviewTitle),
            })),
          });
        })
      : undefined,
  );
  if (!reads.ok) return reads.answer;
  const metas = await previewMetas(request, reads.read);
  return presentPreview(
    request.connectionAccountId,
    request,
    metas,
    (catalog) => catalogMetas(request, metas, catalog),
    reads.read,
    reads.problems,
  );
}

/**
 * One page of the Titles of one Catalog of a List, for the full preview of
 * that Catalog. It reuses the recent read of the preview, so each page reads
 * the Provider again only when that read expired.
 */
export async function previewCatalogTitles(
  request: PreviewRequest & { catalog: ListCatalog; offset: number },
) {
  const reads = await readPreviewSources(request);
  if (!reads.ok) return reads.answer;
  const matching = catalogMetas(
    request,
    await previewMetas(request, reads.read),
    request.catalog,
  );
  const { hidden } = await watchVisibility(
    request.connectionAccountId,
    request.catalogSettings?.hideWatched,
    matching,
  );
  return previewTitlesPage(
    matching.filter((t) => !hidden.has(t.id)),
    request,
  );
}

/** Preview a detection list against the account's cached detection history. */
export async function previewDetectedList(
  request: NewTitlesPreview,
  access: AccountAccess | null,
) {
  const metas = access
    ? await getDetectedMetas(access, request, request.sources)
    : [];
  return presentPreview(
    access?.via === "private" ? access.account.id : null,
    request,
    metas,
    (catalog) =>
      selectNewTitlesCatalog(metas, request, catalog, access?.account.id ?? ""),
  );
}

export async function previewDetectedCatalogTitles(
  request: NewTitlesPreview & { catalog: ListCatalog; offset: number },
  access: AccountAccess | null,
) {
  const matching = access
    ? selectNewTitlesCatalog(
        await getDetectedMetas(access, request, request.sources),
        request,
        request.catalog,
        access.account.id,
      )
    : [];
  const { hidden } = await watchVisibility(
    access?.via === "private" ? access.account.id : null,
    request.catalogSettings?.hideWatched,
    matching,
  );
  return previewTitlesPage(
    matching.filter((t) => !hidden.has(t.id)),
    request,
  );
}

async function previewTitlesPage(
  matching: StremioMeta[],
  { offset, ...posters }: PosterRequest & { offset: number },
) {
  const titles = matching
    .slice(offset, offset + CATALOG_TITLES_PAGE_SIZE)
    .map(toPreviewTitle);
  await addPosters(titles, posters);
  return {
    ok: true,
    total: matching.length,
    titles,
  } satisfies CatalogTitlesResponse;
}
