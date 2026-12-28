import type {
  CatalogBlockingReason,
  CatalogCacheDetail,
  SourceTimingDecision,
} from "../lib/catalog-timing";
import {
  catalogAgeBucket,
  catalogTiming,
  recordCatalogDecisions,
} from "../lib/catalog-timing";
import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import type { TitleType } from "@stremlist/shared/constants";
import type { MergeableList } from "@stremlist/shared/list-merge";
import { sourceKey } from "@stremlist/shared/list-merge";
import type { ProviderId, SourceId } from "@stremlist/shared/providers";
import {
  PROVIDERS,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import type { ConfigList } from "@stremlist/shared/stremio.types";
import { scheduleBackgroundTask } from "../lib/background";
import { mapWithConcurrency } from "../lib/concurrency";
import type {
  QueuePolicy,
  ReadPriority,
  ReadQueue,
} from "../providers/read-priority";
import { OWN_LIST_FRESHNESS_MS } from "../providers/freshness";
import { readQueue, withReadPriority } from "../providers/read-priority";
import { getProvider, isProviderEnabled } from "../providers/registry";
import type {
  ConnectionAccess,
  ProviderAdapter,
  ProviderContext,
  SourceEntry,
  SourceSnapshot,
} from "../providers/types";
import {
  ConnectionExpiredError,
  ReversePageUnsupportedError,
  SourceBusyError,
  SourceUnavailableError,
} from "../providers/types";
import {
  isRecentMovie,
  withDigitalReleases,
  withFirstDigitalReleases,
} from "../titles/digital-release";
import { enrichTitles } from "../titles/enrich";
import { DEFAULT_RESOLVE_BUDGET_MS, resolveEntries } from "../titles/resolver";
import type { AccountAccess } from "./accounts";
import {
  getAccountLists,
  getVisibleLists,
  markAccountFetched,
  visibleLists,
} from "./accounts";
import { forgetConnectionObjects } from "./actions";
import { CATALOG_PAGE_SIZE, LARGE_CATALOG_SIZE } from "./catalog-pages";
import type { CatalogSort } from "./catalog-sort";
import { sortCatalog } from "./catalog-sort";
import type {
  ConnectionIdentity,
  KnownAuthorizations,
} from "./connection-identity";
import {
  isCurrentConnection,
  readCurrentConnection,
} from "./connection-identity";
import { deleteConnection, getConnectionAccess } from "./connections";
import type { OwnedConnectionAccess } from "./connections";
import { recordSynchronization } from "./detections";
import type { FirstTitlesFinder } from "./first-titles";
import { FIRST_CATALOG_PAGE_SIZE } from "./imdb-scraper";
import type { PublicImdbValidation } from "./imdb-stale-refresh";
import {
  cancelImdbBackgroundRefresh,
  IMDB_STALE_FALLBACK_MAX_AGE_MS,
  IMDB_STALE_REVALIDATE_MAX_AGE_MS,
  IMDB_VISIBILITY_WAIT_MS,
  isPublicImdbStaleRefreshSource,
  isWithinImdbStaleWindow,
  revalidatePublicImdbSource,
  scheduleImdbBackgroundRefresh,
} from "./imdb-stale-refresh";
import { withAccountDisplay } from "./metadata";
import {
  deleteCachedList,
  findCachedMeta,
  getCachedList,
  getCachedListMeta,
  isNewCatalog,
  markCachedListStale,
  onCachedListDeleted,
  rememberPageMetas,
  writeCachedList,
} from "./list-cache";
import type { SourceCatalogData, SourceMeta } from "./list-cache";
import {
  mergeListCatalogs,
  mergeSourceCatalogs,
  sourceCaches,
  toFilterableMeta,
  toStremioMeta,
  withLinkBack,
} from "./merged-lists";
import {
  forgetPublicImdbSource,
  isPublicReadInFlight,
  readCatalogSource,
  sourceAccess,
} from "./public-source-reads";
import { listReadQueueMark } from "./read-queue";
import {
  isSharedChart,
  readSharedChart,
  writeSharedChart,
} from "./shared-charts";
import type { RefreshOutcome } from "./sync-status";
import { recordRefreshOutcome, trackCatalogPublication } from "./sync-status";
import { deleteState } from "./watch/state";
import { isTrackedNow } from "./watch/tracking";

const RESUME_RESOLUTION_MS = 2 * 60_000;
const CATALOG_WAIT_MS = 8_000;
const QUEUED_CATALOG_WAIT_MS = 10_000;
const CONTINUATION_WAIT_MS = 200_000;
const STALE_WAIT_MS = 100;
const STALE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Thrown when a List cannot be served at all: the Provider read failed and no
 * cached Catalog is available. Every reason except "unavailable" is an
 * expected state shown as an information card.
 */
export class ListUnavailableError extends Error {
  readonly reason: SourceProblemReason;
  readonly provider: ProviderId;
  readonly sourceRef: string;
  /**
   * The Provider's request queue is long and the read goes on in the
   * background: the List shows soon.
   */
  readonly queued: boolean;

  get hasInformationCard() {
    return this.queued || this.reason !== "unavailable";
  }

  constructor(
    source: SourceId,
    reason: SourceProblemReason,
    message: string,
    { queued = false } = {},
  ) {
    super(message);
    this.name = "ListUnavailableError";
    this.reason = reason;
    this.provider = source.provider;
    this.sourceRef = source.sourceRef;
    this.queued = queued;
  }
}

/**
 * Why a List is read. Each policy is one row of `READ_POLICIES`, so the
 * rules that go together are set together.
 */
type ReadPolicy = "catalog" | "prewarm" | "manual";

interface ReadRules {
  forceFresh: boolean;
  noCacheFallback: boolean;
  marksAccount: boolean;
  resolveBudgetMs: number;
  queue: QueuePolicy;
}

const READ_POLICIES: Record<ReadPolicy, ReadRules> = {
  catalog: {
    forceFresh: false,
    noCacheFallback: false,
    marksAccount: true,
    resolveBudgetMs: DEFAULT_RESOLVE_BUDGET_MS,
    queue: { maxWaitMs: 8_000, partial: true },
  },
  prewarm: {
    forceFresh: false,
    noCacheFallback: false,
    marksAccount: false,
    resolveBudgetMs: 25_000,
    queue: { maxWaitMs: 120_000, partial: true },
  },
  manual: {
    forceFresh: true,
    noCacheFallback: true,
    marksAccount: false,
    resolveBudgetMs: DEFAULT_RESOLVE_BUDGET_MS,
    queue: { maxWaitMs: 10_000 },
  },
};

const EARLY_PAGE_REFRESH_LIMIT = 24;

export type SourceReadEvent =
  | {
      kind: "built";
      source: SourceId;
      connection: OwnedConnectionAccess | null;
      built: BuiltCatalog;
      finishedAt: number;
    }
  | {
      kind: "failed";
      source: SourceId;
      accountId: string | null;
    };

/** How a request reads the Lists of an Account. */
export interface ListRead {
  onPublishing?: (done: Promise<void>, deferred: boolean) => void;
  earlyPage?: { type: TitleType | "mixed"; reverse: boolean };
  overlapPublish?: boolean;
  /** Skip cloning every item through `toFilterableMeta` when the caller strips cache fields on its final slice. */
  keepSourceDates?: boolean;
  onNewTitles?: (metas: SourceMeta[]) => void;
  onSourceRead?: (event: SourceReadEvent) => void;
  accountId: string;
  sort: CatalogSort;
  /**
   * Whether this request may read through the Account's Connection. False for
   * requests that come through a Legacy alias (ADR 0001).
   */
  allowConnection: boolean;
  policy: ReadPolicy;
  /** No read waits in a Provider queue past this time (epoch ms). */
  queueDeadline?: number;
  /** Known authorization versions from the request context (cache read only). */
  authorizations?: KnownAuthorizations;
}

/** The List fields that a read needs. */
type ReadableList = MergeableList & {
  id: string;
  catalogSettings?: CatalogSettings;
};

export function needsDigitalReleases({ catalogSettings }: ReadableList) {
  return catalogSettings?.hideUnreleased === "digital";
}

interface SourceRead extends Omit<ListRead, "sort"> {
  source: SourceId;
  listId: string;
  cacheKey: string;
  priority?: ReadPriority;
  missingManifest?: boolean;
  queue?: Partial<QueuePolicy>;
  revalidateSource?: boolean;
  backgroundWrite?: "create" | "replace";
  prefetched?: BuiltCatalog;
  digitalReleases: boolean;
}

class ConnectionReplacedError extends ConnectionExpiredError {}

interface FreshList {
  data: SourceCatalogData;
  cachedAt: Date;
  generation: string | null;
  interrupted: boolean;
  ticket: string | null;
  connection: ConnectionIdentity | null;
}

type PreparedList = FreshList & {
  publication?: Promise<FreshList>;
  deferred?: boolean;
};

interface InFlightRefresh {
  prepared: Promise<PreparedList>;
  promise: Promise<FreshList>;
  policy: SourceRead["policy"];
  controller: AbortController;
  sharedByForeground: boolean;
}

const inFlightRefreshes = new Map<string, InFlightRefresh>();

onCachedListDeleted((listId) => {
  cancelImdbBackgroundRefresh(listId);
});

/**
 * The Provider context of a Source list read. `accountId` is the
 * Account whose Connection the read may use, or null when the request may
 * not use one (a Legacy alias, a new setup).
 */
export async function providerContext(
  source: SourceId,
  accountId: string | null,
) {
  const { provider, sourceRef } = source;
  const required = sourceRequiresConnection(provider, sourceRef);
  const canUseConnection =
    provider === "trakt"
      ? sourceAccess(provider, sourceRef) !== "public"
      : required && PROVIDERS[provider].connection !== "none";
  if (accountId && canUseConnection) {
    try {
      const connection = await getConnectionAccess(accountId, provider, {
        throwOnReadError: true,
      });
      if (connection) return { connection };
    } catch (error) {
      if (required) throw error;
      return { connection: null, connectionError: error };
    }
  }
  if (required) {
    throw new SourceUnavailableError(
      "needs_connection",
      `${source.provider} ${source.sourceRef} needs a Connection`,
    );
  }
  return { connection: null };
}

function toSourceMeta(
  meta: SourceMeta,
  entry: SourceEntry,
  provider: ProviderId,
) {
  const linked: SourceMeta = {
    ...toStremioMeta(withLinkBack(meta, provider, entry.sourceUrl)),
    ...(meta.enrichedAt ? { enrichedAt: meta.enrichedAt } : {}),
    ...(meta.fallbackDetails ? { fallbackDetails: true } : {}),
  };
  const time = entry.addedAt ? Date.parse(entry.addedAt) : Number.NaN;
  if (Number.isFinite(time)) linked.addedAt = new Date(time).toISOString();
  const aired = entry.latestEpisodeAt
    ? Date.parse(entry.latestEpisodeAt)
    : Number.NaN;
  if (Number.isFinite(aired)) {
    linked.latestEpisodeAt = new Date(aired).toISOString();
  }
  if (
    typeof entry.nextEpisodeRuntimeMinutes === "number" &&
    Number.isInteger(entry.nextEpisodeRuntimeMinutes) &&
    entry.nextEpisodeRuntimeMinutes > 0
  ) {
    linked.nextEpisodeRuntimeMinutes = entry.nextEpisodeRuntimeMinutes;
  }
  return linked;
}

/**
 * The metadata of the Titles in the Catalog cached at `cacheKey`. It gives
 * only the details of a Title: which Titles a Source list has always comes
 * from its Provider. A private Catalog is checked against `connection` when
 * the caller has just read it, and against the database otherwise.
 */
export async function previousMetas(
  config: SourceId & { cacheKey?: string },
  connection: ConnectionAccess | null = null,
) {
  const previous = new Map<string, SourceMeta>();
  const cached = config.cacheKey
    ? await getCachedList(
        config.cacheKey,
        config,
        connection
          ? {
              accountId: connection.accountId,
              byProvider: new Map([
                [
                  connection.provider,
                  { authorization: connection.authorization },
                ],
              ]),
            }
          : undefined,
      )
    : null;
  for (const meta of cached?.data.metas ?? []) previous.set(meta.id, meta);
  return previous;
}

function addDigitalReleases(
  metas: SourceMeta[],
  previous: ReadonlyMap<string, SourceMeta>,
) {
  return withDigitalReleases(metas, (id) => previous.get(id));
}

export interface BuiltCatalog {
  data: SourceCatalogData;
  /** Unresolved entries that no strategy tried yet. */
  deferred: number;
  /** Entries without an IMDb ID yet, in Source list order. */
  unresolvedEntries: SourceEntry[];
  /** Titles with an IMDb ID but no metadata, so they are not shown. */
  withoutMetadata: number;
  /** The Provider read, cut short or not. */
  snapshot: SourceSnapshot & { fetchedAt?: number };
  /** The IMDb ID of each resolved entry. */
  imdbIds: ReadonlyMap<SourceEntry, string>;
}

/** Where an Account keeps its saved Catalog of a Source list, if it has one. */
export async function savedSourceKey(accountId: string, source: SourceId) {
  try {
    return (await getAccountLists(accountId))
      .flatMap(sourceCaches)
      .find((cache) => sourceKey(cache.source) === sourceKey(source))?.cacheKey;
  } catch {
    return undefined;
  }
}

interface BuildConfig extends SourceId {
  /** Where the Source list keeps its cached Catalog. */
  cacheKey?: string;
  /** Time the ID resolver may spend on entries without an IMDb ID. */
  resolveBudgetMs?: number;
  /** Metadata to reuse in place of the Catalog cached at `cacheKey`. */
  savedMetas?: Promise<ReadonlyMap<string, SourceMeta>>;
  /** Wait for the digital release dates: only Lists that hide by them do. */
  digitalReleases?: boolean;
  /** Finds the first Titles before the rest (a preview). */
  firstTitles?: FirstTitlesFinder;
}

async function reusableMetas(
  config: BuildConfig,
  connection: ConnectionAccess | null,
  shared: SourceMeta[] = [],
) {
  const previous = new Map(
    await (config.savedMetas ?? previousMetas(config, connection)),
  );
  for (const meta of shared) {
    previous.set(meta.id, { ...previous.get(meta.id), ...meta });
  }
  return previous;
}

/**
 * The canonical Catalog of a Source list, in provider order. A preview has no
 * `cacheKey`, so it reuses only the metadata that `savedMetas` gives. A
 * public chart is the same for everybody, so the first Account that needs it
 * builds it and the others take that copy while it is fresh. A forced refresh
 * always asks the Provider.
 */
export async function buildCatalog(
  adapter: ProviderAdapter,
  config: BuildConfig,
  ctx: ProviderContext,
) {
  if (ctx.connection || !isSharedChart(config)) {
    return buildFromProvider(adapter, config, ctx);
  }
  const shared = await readSharedChart(config);
  const oldest = Math.max(
    Date.now() - freshnessOf(adapter, config.sourceRef),
    ctx.minFetchedAt ?? 0,
  );
  if (shared && !ctx.forceRefresh && shared.fetchedAt > oldest) {
    return config.digitalReleases
      ? {
          ...shared.built,
          data: {
            metas: await addDigitalReleases(
              shared.built.data.metas,
              await reusableMetas(config, null, shared.built.data.metas),
            ),
          },
        }
      : shared.built;
  }
  const readAt = Date.now();
  const built = await buildFromProvider(
    adapter,
    config,
    ctx,
    shared?.built.data.metas,
  );
  if (config.cacheKey) {
    scheduleBackgroundTask(() => writeSharedChart(config, built, readAt));
  }
  return built;
}

async function buildFromProvider(
  adapter: ProviderAdapter,
  config: BuildConfig,
  ctx: ProviderContext,
  sharedMetas?: SourceMeta[],
) {
  const { firstTitles, savedMetas } = config;
  const snapshot = config.cacheKey
    ? await readCatalogSource(adapter, config.sourceRef, ctx)
    : await adapter.fetchSource(
        config.sourceRef,
        firstTitles
          ? {
              ...ctx,
              onFirstEntries: (entries, end) =>
                firstTitles.offer(adapter, entries, end, savedMetas),
              firstEnd: firstTitles.end,
            }
          : ctx,
      );
  firstTitles?.offer(adapter, snapshot.entries, "all", savedMetas);
  await firstTitles?.resolved();
  if (snapshot.entries.every((entry) => entry.meta)) {
    const metas = snapshot.entries.flatMap((entry) =>
      entry.meta ? [toSourceMeta(entry.meta, entry, config.provider)] : [],
    );
    return {
      data: {
        metas:
          config.digitalReleases && metas.some((meta) => isRecentMovie(meta))
            ? await addDigitalReleases(
                metas,
                await reusableMetas(config, ctx.connection, sharedMetas),
              )
            : metas,
      },
      deferred: 0,
      unresolvedEntries: [],
      withoutMetadata: 0,
      snapshot,
      imdbIds: new Map(
        snapshot.entries.flatMap((entry) =>
          entry.meta ? [[entry, entry.meta.id] as const] : [],
        ),
      ),
    };
  }

  const { resolved, unresolvedEntries, deferred } = await resolveEntries(
    adapter,
    snapshot.entries,
    { budgetMs: config.resolveBudgetMs ?? DEFAULT_RESOLVE_BUDGET_MS },
  );

  const previous = await reusableMetas(config, ctx.connection, sharedMetas);
  let imdbFailed = false;
  const enriched = await enrichTitles(
    resolved
      .filter(({ entry }) => !entry.meta)
      .map(({ imdbId, entry }) => ({ imdbId, type: entry.type })),
    previous,
    { onImdbFailure: () => (imdbFailed = true) },
  );

  const seen = new Set<string>();
  const metas: SourceMeta[] = [];
  let unknown = 0;
  for (const { imdbId, entry } of resolved) {
    const meta = entry.meta ?? enriched.get(imdbId);
    if (!meta) {
      unknown += 1;
      continue;
    }
    const key = `${meta.type}:${meta.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    metas.push(toSourceMeta(meta, entry, config.provider));
  }

  if (config.cacheKey && unknown > 0 && imdbFailed) {
    throw new SourceUnavailableError(
      "unavailable",
      "Incomplete title metadata",
    );
  }

  if (unresolvedEntries.length > 0 || unknown > 0) {
    console.log(
      `List ${config.cacheKey ?? "preview"} (${config.provider}): ${metas.length} titles, ${unresolvedEntries.length} unresolved entries (${deferred} not tried yet), ${unknown} without metadata`,
    );
  }
  return {
    data: {
      metas: config.digitalReleases
        ? await addDigitalReleases(metas, previous)
        : metas,
    },
    deferred,
    unresolvedEntries,
    withoutMetadata: unknown,
    snapshot,
    imdbIds: new Map(resolved.map(({ entry, imdbId }) => [entry, imdbId])),
  };
}

function freshnessOf(adapter: ProviderAdapter, sourceRef: string) {
  return adapter.freshnessFor?.(sourceRef) ?? adapter.freshnessMs;
}

async function fetchAndCacheList(read: SourceRead, signal: AbortSignal) {
  const rules = READ_POLICIES[read.policy];
  const mark =
    read.policy === "prewarm"
      ? listReadQueueMark({ ...read.source, listId: read.listId })
      : null;
  const policy = { ...rules.queue, ...read.queue };
  const queue = readQueue(
    {
      ...policy,
      partial: policy.partial === true && read.priority !== "background",
      maxWaitMs: Math.min(
        policy.maxWaitMs,
        Math.max(0, (read.queueDeadline ?? Infinity) - Date.now()),
      ),
      onQueued: mark
        ? (waitMs) => {
            mark.queued(waitMs);
          }
        : undefined,
    },
    signal,
  );
  try {
    return await readAndCacheList(read, signal, queue);
  } finally {
    await mark?.done();
  }
}

async function readAndCacheList(
  read: SourceRead,
  signal: AbortSignal,
  queue: ReadQueue,
) {
  const { source, cacheKey } = read;
  const adapter = getProvider(source.provider);
  const rules = READ_POLICIES[read.policy];
  let connection: OwnedConnectionAccess | null = null;
  const record = async (outcome: RefreshOutcome, fetchedAt?: Date) => {
    if (!signal.aborted) {
      await recordRefreshOutcome(
        { ...source, listId: read.listId },
        outcome,
        connection,
        read.policy === "catalog" &&
          (read.priority === "interactive" ||
            read.backgroundWrite === "create") &&
          cacheKey === read.listId &&
          !adapter.queuedReads &&
          fetchedAt
          ? { accountId: read.accountId, fetchedAt }
          : undefined,
      );
    }
  };

  const startedAt = new Date();
  let built: BuiltCatalog;
  try {
    if (!isProviderEnabled(source.provider)) {
      throw new SourceUnavailableError(
        "disabled",
        `${source.provider} is turned off`,
      );
    }
    const ctx = read.prefetched
      ? { connection: null }
      : await providerContext(
          source,
          read.allowConnection ? read.accountId : null,
        );
    connection = ctx.connection;
    built =
      read.prefetched ??
      (await withReadPriority(
        read.priority ?? "interactive",
        () =>
          buildCatalog(
            adapter,
            {
              ...source,
              cacheKey,
              resolveBudgetMs: rules.resolveBudgetMs,
              digitalReleases: read.digitalReleases,
            },
            read.policy === "manual" || read.revalidateSource
              ? { ...ctx, forceRefresh: true }
              : ctx,
          ),
        queue,
      ).catch((error: unknown) => {
        throw (
          ("connectionError" in ctx ? ctx.connectionError : undefined) ?? error
        );
      }));
  } catch (error) {
    if (!(error instanceof SourceBusyError)) {
      await record({ kind: "failed", problem: sourceProblemReason(error) });
      read.onSourceRead?.({
        kind: "failed",
        source,
        accountId: read.allowConnection ? read.accountId : null,
      });
    }
    throw error;
  }

  const checkedConnection = connection
    ? await readCurrentConnection(connection.identity)
    : null;
  if (connection && !checkedConnection) {
    read.onSourceRead?.({
      kind: "failed",
      source,
      accountId: read.accountId,
    });
    throw new ConnectionReplacedError(source.provider);
  }
  const { data, deferred } = built;
  const cachedAt = new Date();
  const interrupted = built.snapshot.interrupted === true;
  const resume = {
    interrupted,
    ticket: queue.ticket,
    connection: connection?.identity ?? null,
  };
  if (signal.aborted) return { data, cachedAt, generation: null, ...resume };
  read.onSourceRead?.({
    kind: "built",
    source,
    connection,
    built,
    finishedAt: cachedAt.getTime(),
  });
  let storedAt = built.snapshot.fetchedAt ?? cachedAt.getTime();
  if (deferred > 0 || interrupted) {
    const age = Math.max(
      freshnessOf(adapter, source.sourceRef) - RESUME_RESOLUTION_MS,
      0,
    );
    storedAt = Math.min(storedAt, cachedAt.getTime() - age);
  }
  const earlyDefer =
    !!read.earlyPage &&
    !!read.onPublishing &&
    !!read.missingManifest &&
    !read.revalidateSource &&
    read.priority === "interactive" &&
    !connection &&
    !interrupted &&
    built.snapshot.complete &&
    deferred === 0 &&
    data.metas.length > 0 &&
    data.metas.length <= FIRST_CATALOG_PAGE_SIZE &&
    inFlightRefreshes.size <= EARLY_PAGE_REFRESH_LIMIT;
  const createOnly = read.backgroundWrite === "create" || earlyDefer;
  const conditional = read.backgroundWrite === "replace" || createOnly;
  const publish = async () => {
    const syncHistory = async () => {
      if (!signal.aborted && built.snapshot.complete) {
        await recordSynchronization(
          { ...source, accountId: read.accountId, listId: read.listId },
          adapter,
          built.snapshot.entries,
          built.imdbIds,
          {
            startedAt,
            connection: checkedConnection,
            onAdded: read.onNewTitles
              ? (ids) => {
                  if (!signal.aborted) {
                    read.onNewTitles?.(
                      data.metas.filter((meta) => ids.has(meta.id)),
                    );
                  }
                }
              : undefined,
          },
        );
      }
    };
    const save = async () => {
      const started = performance.now();
      let generation: string | null = null;
      try {
        generation = await writeCachedList(
          cacheKey,
          data,
          new Date(storedAt),
          source,
          connection?.identity,
          startedAt,
          {
            onlyUpdateExisting: read.backgroundWrite === "replace",
            createOnly,
            keepEmpty:
              connection !== null &&
              built.snapshot.complete &&
              built.snapshot.entries.length === 0,
          },
        );
      } catch (error) {
        console.error(`Failed to cache list ${cacheKey} in R2:`, error);
      }
      if (read.policy === "catalog") {
        console.log(
          "catalog_publish",
          JSON.stringify({
            ms: Math.round(performance.now() - started),
            large: data.metas.length >= LARGE_CATALOG_SIZE,
            saved: generation !== null,
            deferred: createOnly,
          }),
        );
      }
      if (conditional && generation === null) return null;
      await record(
        generation === null
          ? { kind: "unsaved" }
          : { kind: "saved", titleCount: data.metas.length },
        cachedAt,
      );
      return generation;
    };
    let generation: string | null;
    if (read.policy === "catalog" && !conditional && !connection) {
      [generation] = await Promise.all([save(), syncHistory()]);
    } else {
      generation = await save();
      if (!conditional || generation !== null) await syncHistory();
    }
    return { data, cachedAt, generation, ...resume };
  };

  const overlap =
    !!read.overlapPublish &&
    !!read.onPublishing &&
    !conditional &&
    !connection &&
    built.snapshot.complete &&
    deferred === 0;
  if (earlyDefer || overlap) {
    if (earlyDefer) rememberPageMetas(cacheKey, source, data.metas);
    const publication = publish();
    return {
      data,
      cachedAt,
      generation: null,
      ...resume,
      publication,
      deferred: earlyDefer,
    };
  }
  return publish();
}

function refreshKey(
  read: Pick<SourceRead, "cacheKey" | "source" | "allowConnection">,
) {
  return `${read.cacheKey}:${read.source.provider}:${read.source.sourceRef}:${read.allowConnection ? "c" : "p"}`;
}

function refreshList(
  read: SourceRead,
  {
    supersede = false,
    signal,
  }: { supersede?: boolean; signal?: AbortSignal } = {},
) {
  const key = refreshKey(read);
  const existing = inFlightRefreshes.get(key);
  const revalidate = read.policy === "manual" && existing?.policy !== "manual";
  if (existing && !supersede && !revalidate) {
    if (!read.backgroundWrite) existing.sharedByForeground = true;
    return { ...existing, joined: true };
  }
  existing?.controller.abort();

  const controller = new AbortController();
  const onExternalAbort = () => {
    if (!refresh.sharedByForeground) controller.abort();
  };
  if (signal && read.backgroundWrite) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const prepared: Promise<PreparedList> =
    existing && revalidate
      ? existing.promise
          .catch(() => undefined)
          .then(() => fetchAndCacheList(read, controller.signal))
      : fetchAndCacheList(read, controller.signal);
  const refresh: InFlightRefresh = {
    prepared,
    promise: prepared.then((fresh) => fresh.publication ?? fresh),
    policy: read.policy,
    controller,
    sharedByForeground: !read.backgroundWrite,
  };
  inFlightRefreshes.set(key, refresh);
  const clear = () => {
    signal?.removeEventListener("abort", onExternalAbort);
    if (inFlightRefreshes.get(key) === refresh) inFlightRefreshes.delete(key);
  };
  void refresh.promise.then(clear, clear);
  return { ...refresh, joined: false };
}

function schedulePublicImdbBackgroundRefresh(
  read: SourceRead,
  freshnessMs: number,
) {
  const { source, cacheKey } = read;
  scheduleImdbBackgroundRefresh({
    cacheKey,
    sourceRef: source.sourceRef,
    run: async (signal) => {
      if (signal.aborted) return;
      const current = await getCachedListMeta(cacheKey, source);
      if (current?.hasConnection || (!current && !isNewCatalog(cacheKey)))
        return;
      if (
        current &&
        current.cachedAt.getTime() > 0 &&
        Date.now() - current.cachedAt.getTime() < freshnessMs
      ) {
        return;
      }
      await refreshList(
        {
          ...read,
          onPublishing: undefined,
          priority: "background",
          backgroundWrite: current ? "replace" : "create",
        },
        { signal },
      ).promise;
    },
    onRevoked: () => purgeImdbCatalog(cacheKey, source.sourceRef),
  });
}

/**
 * Schedule a background read of the first `limit` public IMDb lists whose
 * cached Catalog is expired but may still be served once IMDb confirms that
 * the list is public.
 */
export async function refreshExpiredImdbCatalogs(
  reads: SourceRead[],
  limit: number,
) {
  const checked = await Promise.all(
    reads.map(async (read) => {
      const { source, cacheKey } = read;
      const freshnessMs = freshnessOf(
        getProvider(source.provider),
        source.sourceRef,
      );
      const cached = await getCachedListMeta(cacheKey, source);
      const expired =
        cached !== null &&
        !cached.hasConnection &&
        isWithinImdbStaleWindow(cached.cachedAt.getTime(), freshnessMs);
      return { read, freshnessMs, expired };
    }),
  );
  for (const { read, freshnessMs } of checked
    .filter(({ expired }) => expired)
    .slice(0, limit))
    schedulePublicImdbBackgroundRefresh(read, freshnessMs);
}

async function readFirstImdbPage(
  read: SourceRead,
  adapter: ProviderAdapter,
  freshnessMs: number,
) {
  const firstPage = read.earlyPage;
  if (!firstPage || !isProviderEnabled(read.source.provider)) return null;
  let built: BuiltCatalog;
  try {
    built = await withReadPriority("interactive", () =>
      buildCatalog(
        adapter,
        {
          ...read.source,
          cacheKey: read.cacheKey,
          resolveBudgetMs: READ_POLICIES[read.policy].resolveBudgetMs,
          digitalReleases: read.digitalReleases,
        },
        { connection: null, firstPage: { reverse: firstPage.reverse } },
      ),
    );
  } catch (error) {
    if (error instanceof ReversePageUnsupportedError) return null;
    await recordRefreshOutcome(
      { ...read.source, listId: read.listId },
      { kind: "failed", problem: sourceProblemReason(error) },
      null,
    );
    throw error;
  }
  if (!built.snapshot.hasMore) {
    return { kind: "complete" as const, built };
  }
  const matching =
    firstPage.type === "mixed"
      ? built.data.metas.length
      : built.data.metas.filter((meta) => meta.type === firstPage.type).length;
  if (matching < CATALOG_PAGE_SIZE) return null;
  rememberPageMetas(read.cacheKey, read.source, built.data.metas);
  schedulePublicImdbBackgroundRefresh(read, freshnessMs);
  return {
    kind: "partial" as const,
    catalog: {
      data: built.data,
      generation: read.cacheKey,
      readAt: null,
    },
  };
}

function continueInBackground(read: SourceRead, refresh: InFlightRefresh) {
  if (refresh.policy !== "catalog") return;
  scheduleBackgroundTask(async () => {
    const stopped = await refresh.promise.then(
      (fresh) => (fresh.interrupted ? { ticket: fresh.ticket } : null),
      (error: unknown) =>
        error instanceof SourceBusyError ? { ticket: error.ticket } : null,
    );
    if (!stopped) return;
    try {
      const { cachedAt } = await refreshList({
        ...read,
        policy: "prewarm",
        priority: "interactive",
        queue: { maxWaitMs: CONTINUATION_WAIT_MS, ticket: stopped.ticket },
      }).promise;
      await markAccountFetched(read.accountId, cachedAt, { throttle: true });
    } catch (error) {
      console.warn(
        `The background read of list ${read.cacheKey} (${read.source.provider}) stopped:`,
        error instanceof Error ? error.message : error,
      );
    }
  });
}

async function currentRefresh(
  read: SourceRead,
  started: ReturnType<typeof refreshList>,
  onRetry: (refresh: InFlightRefresh) => void,
) {
  let refresh = started;
  for (;;) {
    try {
      const fresh: PreparedList = await (read.onPublishing
        ? refresh.prepared
        : refresh.promise);
      if (
        !refresh.joined ||
        !fresh.connection ||
        (await isCurrentConnection(fresh.connection))
      ) {
        return { fresh, refresh };
      }
    } catch (error) {
      if (!refresh.joined || !(error instanceof ConnectionReplacedError)) {
        throw error;
      }
      await Promise.allSettled([refresh.promise]);
    }
    refresh = refreshList(read);
    onRetry(refresh);
  }
}

async function settlesWithin(work: Promise<unknown>, ms: number) {
  const late = Promise.withResolvers<false>();
  const timer = setTimeout(late.resolve, ms, false);
  try {
    return await Promise.race([work.then(() => true), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function finishInBackground(read: SourceRead, refresh: InFlightRefresh) {
  const { source, cacheKey } = read;
  scheduleBackgroundTask(async () => {
    try {
      const { cachedAt } = await refresh.promise;
      await markAccountFetched(read.accountId, cachedAt, { throttle: true });
    } catch (error) {
      console.warn(
        `Refreshing list ${cacheKey} (${source.provider}) in the background failed:`,
        error instanceof Error ? error.message : error,
      );
      if (await forgetRevokedCatalog(source, cacheKey, error)) return;
      if (sourceProblemReason(error) === "needs_connection") {
        await markCachedListStale(cacheKey);
      }
    }
  });
}

function contentGeneration(listId: string, data: SourceCatalogData) {
  return `${listId}:${data.metas.map((meta) => `${meta.type}:${meta.id}`).join(",")}`;
}

/**
 * The reason of a failed Source list read. An expired Connection is an
 * expected state (the user revoked access): it asks to connect again instead
 * of a server error.
 */
export function sourceProblemReason(error: unknown) {
  if (error instanceof SourceUnavailableError) return error.reason;
  if (error instanceof ConnectionExpiredError) return "needs_connection";
  return "unavailable";
}

interface SourceCatalog {
  data: SourceCatalogData;
  generation: string;
  readAt: Date | null;
  stale?: boolean;
}

async function readSourceCatalog(
  read: SourceRead,
  onDecision?: (decision: SourceTimingDecision) => void,
) {
  if (read.policy !== "catalog") return loadSourceCatalog(read, { onDecision });
  const wait = getProvider(read.source.provider).queuedReads
    ? QUEUED_CATALOG_WAIT_MS
    : CATALOG_WAIT_MS;
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(deadline.resolve, wait, null);
  const work = loadSourceCatalog(read, {
    onServable: () => clearTimeout(timer),
    onDecision,
  });
  try {
    const catalog = await Promise.race([work, deadline.promise]);
    if (catalog) return catalog;
    scheduleBackgroundTask(async () => {
      const done = await work.catch(() => null);
      if (done?.readAt) {
        await markAccountFetched(read.accountId, done.readAt, {
          throttle: true,
        });
      }
    });
    throw new ListUnavailableError(
      read.source,
      "unavailable",
      "The read goes on",
      { queued: true },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function purgeImdbCatalog(cacheKey: string, ref: string) {
  forgetPublicImdbSource(ref);
  await deleteCachedList(cacheKey).catch((error: unknown) => {
    console.error("Could not clear the revoked IMDb catalog", error);
  });
}

const imdbFailureReports = new WeakMap<object, Map<string, Promise<void>>>();

function reportImdbFailureOnce(
  read: SourceRead,
  validation: Exclude<PublicImdbValidation, { status: "public" }>,
) {
  const { source, cacheKey } = read;
  const revoked = validation.status === "revoked";
  const reports =
    imdbFailureReports.get(validation) ?? new Map<string, Promise<void>>();
  let pending = reports.get(cacheKey);
  if (!pending) {
    pending = Promise.all([
      revoked ? purgeImdbCatalog(cacheKey, source.sourceRef) : undefined,
      recordRefreshOutcome(
        { ...source, listId: read.listId },
        {
          kind: "failed",
          problem: revoked ? validation.reason : "unavailable",
        },
        null,
      ),
    ]).then(() => undefined);
    reports.set(cacheKey, pending);
    imdbFailureReports.set(validation, reports);
  }
  return pending;
}

function finishImdbCheckInBackground(
  read: SourceRead,
  check: Promise<PublicImdbValidation>,
  freshnessMs: number,
  servedCopyAt: Date,
) {
  scheduleBackgroundTask(async () => {
    const validation = await check;
    if (validation.status === "public") {
      schedulePublicImdbBackgroundRefresh(read, freshnessMs);
      return;
    }
    if (validation.status === "unavailable") {
      const current = await getCachedListMeta(read.cacheKey, read.source);
      const refreshedSince =
        current !== null && current.cachedAt > servedCopyAt;
      if (refreshedSince) return;
    }
    await reportImdbFailureOnce(read, validation);
  });
}

async function loadSourceCatalog(
  read: SourceRead,
  hooks?: {
    onServable?: () => void;
    onDecision?: (decision: SourceTimingDecision) => void;
  },
) {
  const { source, cacheKey } = read;
  const rules = READ_POLICIES[read.policy];
  const adapter = getProvider(source.provider);
  const freshnessMs = freshnessOf(adapter, source.sourceRef);
  const queued = adapter.queuedReads === true && read.policy === "catalog";
  const report = (decision: SourceTimingDecision) => {
    hooks?.onDecision?.(decision);
  };
  let servable = false;
  let revalidateSource = false;
  let missingManifest = false;
  let publicImdb = false;
  let explicitlyInvalidated = false;
  let cachedCount: number | undefined;
  let ageBucket: SourceTimingDecision["ageBucket"];
  let expired: Pick<SourceCatalog, "data" | "generation"> | undefined;
  if (!rules.forceFresh) {
    const publicImdbSource = isPublicImdbStaleRefreshSource(source);
    publicImdb =
      read.policy === "catalog" && !rules.noCacheFallback && publicImdbSource;
    const manifest = publicImdb
      ? await getCachedListMeta(cacheKey, source, read.authorizations)
      : null;
    missingManifest = publicImdb && !manifest && isNewCatalog(cacheKey);

    const validate =
      publicImdb &&
      manifest !== null &&
      !manifest.hasConnection &&
      isWithinImdbStaleWindow(manifest.cachedAt.getTime(), freshnessMs);
    const loading = validate
      ? getCachedList(cacheKey, source, read.authorizations)
      : null;
    const check = validate
      ? revalidatePublicImdbSource(adapter, source.sourceRef)
      : null;
    const slowCheck =
      check !== null &&
      manifest !== null &&
      manifest.metaCount > 0 &&
      Date.now() - manifest.cachedAt.getTime() <=
        IMDB_STALE_FALLBACK_MAX_AGE_MS &&
      !(await settlesWithin(check, IMDB_VISIBILITY_WAIT_MS));
    if (slowCheck) {
      finishImdbCheckInBackground(read, check, freshnessMs, manifest.cachedAt);
    }
    const validation = slowCheck
      ? ({ status: "pending" } as const)
      : await check;
    if (
      validation?.status === "revoked" ||
      validation?.status === "unavailable"
    ) {
      await reportImdbFailureOnce(read, validation);
      if (validation.status === "revoked") {
        report({
          provider: source.provider,
          cache: "expired",
          cacheDetail: "expired_blocking",
          ageBucket: manifest
            ? catalogAgeBucket(manifest.cachedAt.getTime(), freshnessMs)
            : undefined,
          shared: false,
          blockingReason: "validation_uncertain",
          metaCount: manifest?.metaCount,
        });
        throw new ListUnavailableError(
          source,
          validation.reason,
          "IMDb access revoked",
        );
      }
    }

    const cached = await (loading ??
      getCachedList(cacheKey, source, read.authorizations));
    const now = Date.now();
    const cachedAtMs =
      cached?.cachedAt.getTime() ?? manifest?.cachedAt.getTime();
    explicitlyInvalidated = cachedAtMs === 0;
    ageBucket =
      cachedAtMs !== undefined
        ? catalogAgeBucket(cachedAtMs, freshnessMs, now)
        : undefined;
    cachedCount = cached?.data.metas.length ?? manifest?.metaCount;
    revalidateSource =
      explicitlyInvalidated ||
      (publicImdbSource && !cached && !manifest && !isNewCatalog(cacheKey));
    servable = !rules.noCacheFallback && (cached?.data.metas.length ?? 0) > 0;
    if (cached && !revalidateSource) {
      const age = now - cached.cachedAt.getTime();
      const freshForMs =
        cached.data.metas.length > 0
          ? freshnessMs
          : Math.min(freshnessMs, OWN_LIST_FRESHNESS_MS);
      if (age < freshForMs) {
        report({
          provider: source.provider,
          cache: "ready",
          cacheDetail: "ready",
          ageBucket: "fresh",
          shared: false,
          metaCount: cached.data.metas.length,
        });
        hooks?.onServable?.();
        return {
          data: cached.data,
          generation: cached.generation,
          readAt: null,
        };
      }
      const maxAllowedStaleAge =
        validation?.status === "public"
          ? IMDB_STALE_REVALIDATE_MAX_AGE_MS
          : IMDB_STALE_FALLBACK_MAX_AGE_MS;
      if (validation && age <= maxAllowedStaleAge) {
        report({
          provider: source.provider,
          cache: "expired",
          cacheDetail: "stale_served",
          ageBucket,
          shared: false,
          metaCount: cached.data.metas.length,
        });
        hooks?.onServable?.();
        if (validation.status === "public") {
          schedulePublicImdbBackgroundRefresh(read, freshnessMs);
        }
        return {
          data: cached.data,
          generation: cached.generation,
          readAt: null,
          stale: true,
        };
      }
      if (servable && queued) {
        report({
          provider: source.provider,
          cache: "expired",
          cacheDetail: "stale_served",
          ageBucket,
          shared: false,
          metaCount: cached.data.metas.length,
        });
        hooks?.onServable?.();
        const refresh = refreshList({
          ...read,
          onPublishing: undefined,
          priority: "background",
        });
        scheduleBackgroundTask(() =>
          refresh.promise.catch(async (error: unknown) => {
            if (error instanceof SourceBusyError) return;
            if (await forgetRevokedCatalog(source, cacheKey, error)) return;
            console.warn(
              `Refreshing list ${cacheKey} (${source.provider}) in the background failed:`,
              error instanceof Error ? error.message : error,
            );
          }),
        );
        return {
          data: cached.data,
          generation: cached.generation,
          readAt: null,
          stale: true,
        };
      }
      if (
        servable &&
        read.policy === "catalog" &&
        !publicImdb &&
        age <= STALE_MAX_AGE_MS
      ) {
        expired = { data: cached.data, generation: cached.generation };
      }
    }
    if (validation?.status === "unavailable") {
      report({
        provider: source.provider,
        cache: cached ? "expired" : "cold",
        cacheDetail: cached ? "expired_blocking" : "cold",
        ageBucket,
        shared: false,
        blockingReason: cached ? "validation_uncertain" : "cold",
        metaCount: cachedCount,
      });
      throw new ListUnavailableError(
        source,
        "unavailable",
        cached
          ? "IMDb is unavailable and the cache is older than 24 hours"
          : "IMDb is unavailable and the cache is missing",
      );
    }
  }

  try {
    let prefetched: BuiltCatalog | undefined;
    let firstPageFallback = false;
    let sharedFirstPage = false;
    if (
      publicImdb &&
      missingManifest &&
      read.earlyPage &&
      !servable &&
      !revalidateSource &&
      !inFlightRefreshes.has(refreshKey(read))
    ) {
      sharedFirstPage = isPublicReadInFlight(
        source.provider,
        source.sourceRef,
        { reverse: read.earlyPage.reverse },
      );
      const first = await readFirstImdbPage(read, adapter, freshnessMs);
      if (first?.kind === "partial") {
        report({
          provider: source.provider,
          cache: "cold",
          cacheDetail: "first_page",
          shared: sharedFirstPage,
          metaCount: first.catalog.data.metas.length,
        });
        hooks?.onServable?.();
        return first.catalog;
      }
      if (first?.kind === "complete") prefetched = first.built;
      else firstPageFallback = true;
    }
    const sharedPublic =
      !prefetched &&
      !revalidateSource &&
      isPublicReadInFlight(source.provider, source.sourceRef);
    const interactive: SourceRead = {
      ...read,
      priority: "interactive",
      revalidateSource,
      missingManifest,
      prefetched,
    };
    const started = refreshList(interactive);
    const shared = started.joined || sharedPublic || sharedFirstPage;
    const cacheState = servable || explicitlyInvalidated ? "expired" : "cold";
    const cacheDetail: CatalogCacheDetail = explicitlyInvalidated
      ? "invalidated"
      : servable
        ? "expired_blocking"
        : "cold";
    const blockingReason: CatalogBlockingReason = explicitlyInvalidated
      ? "invalidated"
      : firstPageFallback
        ? "first_page_fallback"
        : revalidateSource && !servable
          ? "deleted_or_missing"
          : !servable
            ? "cold"
            : publicImdb && ageBucket === "stale_over_7d"
              ? "over_7d"
              : "provider_sync";
    report({
      provider: source.provider,
      cache: cacheState,
      cacheDetail,
      ageBucket,
      shared,
      blockingReason,
      metaCount: cachedCount,
    });
    if (queued) continueInBackground(read, started);
    const ready = currentRefresh(interactive, started, (retry) => {
      if (queued) continueInBackground(read, retry);
    });
    if (expired && !(await settlesWithin(ready, STALE_WAIT_MS))) {
      report({
        provider: source.provider,
        cache: "expired",
        cacheDetail: "stale_served",
        ageBucket,
        shared,
        metaCount: cachedCount,
      });
      hooks?.onServable?.();
      finishInBackground(read, started);
      return { ...expired, readAt: null, stale: true };
    }
    const { fresh, refresh } = await ready;
    report({
      provider: source.provider,
      cache: cacheState,
      cacheDetail,
      ageBucket,
      shared,
      blockingReason,
      metaCount: fresh.data.metas.length,
    });
    if (fresh.publication && read.onPublishing) {
      const done = refresh.promise.then(({ cachedAt, generation }) =>
        generation !== null
          ? markAccountFetched(read.accountId, cachedAt, { throttle: true })
          : undefined,
      );
      trackCatalogPublication(read.listId, done);
      read.onPublishing(done, fresh.deferred === true);
      return { data: fresh.data, generation: cacheKey, readAt: null };
    }
    return {
      data: fresh.data,
      generation: fresh.generation ?? contentGeneration(cacheKey, fresh.data),
      readAt: fresh.cachedAt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    (error instanceof SourceBusyError ? console.warn : console.error)(
      `Reading list ${cacheKey} (${source.provider}) did not finish:`,
      message,
    );

    const reason = sourceProblemReason(error);
    const revoked = await forgetRevokedCatalog(source, cacheKey, error);
    const providerDropped = reason === "needs_connection" || revoked;
    const waiting =
      error instanceof SourceBusyError && read.policy === "catalog";
    if (!rules.noCacheFallback && !providerDropped && !waiting) {
      const cached = await getCachedList(cacheKey, source);
      const cachedAtMs = cached?.cachedAt.getTime() ?? 0;
      const allowFallback =
        cached &&
        cached.data.metas.length > 0 &&
        (!publicImdb ||
          cachedAtMs === 0 ||
          Date.now() - cachedAtMs <= IMDB_STALE_FALLBACK_MAX_AGE_MS);
      if (allowFallback) {
        report({
          provider: source.provider,
          cache: "expired",
          cacheDetail: cachedAtMs === 0 ? "invalidated" : "stale_served",
          ageBucket: catalogAgeBucket(cachedAtMs, freshnessMs),
          shared: false,
          metaCount: cached.data.metas.length,
        });
        return {
          data: cached.data,
          generation: cached.generation,
          readAt: null,
          stale: true,
        };
      }
    }

    throw new ListUnavailableError(
      source,
      sourceProblemReason(error),
      `Failed to read list ${cacheKey} and no cache available: ${message}`,
      { queued: error instanceof SourceBusyError },
    );
  }
}

async function forgetRevokedCatalog(
  source: SourceId,
  cacheKey: string,
  error: unknown,
) {
  const reason = sourceProblemReason(error);
  if (
    source.provider === "imdb" &&
    (reason === "private" || reason === "not_found")
  ) {
    await purgeImdbCatalog(cacheKey, source.sourceRef);
    return true;
  }
  const revoked =
    source.provider === "plex"
      ? ["private", "not_found", "needs_connection"].includes(reason)
      : source.provider === "letterboxd" && reason === "not_found";
  if (!revoked) return false;
  await deleteCachedList(cacheKey).catch((deleteError: unknown) => {
    console.error(
      `Clearing the revoked Catalog ${cacheKey} failed:`,
      deleteError instanceof Error ? deleteError.message : deleteError,
    );
  });
  return true;
}

/**
 * The Titles of a List, sorted, with the posters of their metadata: the
 * caller applies the Account's display settings (`withAccountDisplay`) to
 * what it serves. Each Source list is
 * read and cached on its own (a List with one Source list has only one), and
 * a merged List shows their Titles once each (ADR 0006). A Source list that
 * cannot be served is left out, so the others still show; the List fails
 * only when none can be served, or on a manual refresh when any of them
 * fails.
 */
export async function getListCatalog(list: ReadableList, read: ListRead) {
  const rules = READ_POLICIES[read.policy];
  const sources = sourceCaches(list);
  const singleCatalog = read.policy === "catalog" && sources.length === 1;
  const timing = read.policy === "catalog" ? catalogTiming() : undefined;
  const decisions: (SourceTimingDecision | undefined)[] = Array.from({
    length: sources.length,
  });
  const results = await Promise.allSettled(
    sources.map(({ source, cacheKey }, index) =>
      readSourceCatalog(
        {
          accountId: read.accountId,
          allowConnection: read.allowConnection,
          policy: read.policy,
          onNewTitles: read.onNewTitles,
          onSourceRead: read.onSourceRead,
          earlyPage: singleCatalog ? read.earlyPage : undefined,
          overlapPublish: read.overlapPublish,
          onPublishing:
            singleCatalog &&
            read.sort.by !== "random" &&
            read.sort.tieBreak?.by !== "random"
              ? read.onPublishing
              : undefined,
          listId: list.id,
          digitalReleases: needsDigitalReleases(list),
          source: { provider: source.provider, sourceRef: source.sourceRef },
          cacheKey,
          queueDeadline: read.queueDeadline,
          authorizations: read.authorizations,
        },
        timing
          ? (decision) => {
              decisions[index] = decision;
            }
          : undefined,
      ),
    ),
  );
  const collected = decisions.filter(
    (decision): decision is SourceTimingDecision => decision !== undefined,
  );
  const catalogs: SourceCatalog[] = [];
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") catalogs.push(result.value);
    else failures.push(result.reason);
  }
  if (read.policy === "catalog" && catalogs.length === 0) {
    recordCatalogDecisions(timing, collected, LARGE_CATALOG_SIZE);
    throw (
      failures.find(
        (error) =>
          !(error instanceof ListUnavailableError && error.hasInformationCard),
      ) ?? failures[0]
    );
  }
  if (catalogs.length === 0 || (rules.noCacheFallback && failures.length > 0)) {
    recordCatalogDecisions(timing, collected, LARGE_CATALOG_SIZE);
    throw failures[0];
  }
  if (failures.length > 0) {
    console.warn(
      `List ${list.id}: ${failures.length} of ${results.length} Source lists left out of the merged Catalog`,
    );
  }

  const readAt = catalogs.reduce<Date | null>(
    (latest, { readAt }) =>
      readAt && (!latest || readAt > latest) ? readAt : latest,
    null,
  );
  if (readAt && rules.marksAccount) {
    await markAccountFetched(read.accountId, readAt, { throttle: true });
  }
  const sourceMetas = catalogs.map((catalog) => catalog.data.metas);
  const mergedMetas = mergeListCatalogs(
    list,
    needsDigitalReleases(list)
      ? await Promise.all(sourceMetas.map(withFirstDigitalReleases))
      : sourceMetas,
  );
  recordCatalogDecisions(
    timing,
    collected,
    LARGE_CATALOG_SIZE,
    mergedMetas.length,
  );
  const sorted = sortCatalog(
    mergedMetas,
    read.sort,
    catalogs.map((catalog) => catalog.generation).join("|"),
  );
  return {
    metas: read.keepSourceDates ? sorted : sorted.map(toFilterableMeta),
    ...(catalogs.some((catalog) => catalog.stale) ? { stale: true } : {}),
  };
}

/**
 * One Title's metadata for a Stremio detail page, from the cache only: never
 * a Provider read, never a write, never a throw. A miss answers null so
 * Stremio falls back to Cinemeta. (The old per-request fan-out that re-read
 * stale lists caused the production 500/504 storm on /meta.)
 */
export async function findMetaInAccountCache(
  access: AccountAccess,
  type: string,
  id: string,
  context?: { lists: ConfigList[]; authorizations: KnownAuthorizations },
  onError?: () => void,
) {
  if (access.account.metadataLanguage === "stremio") return null;
  try {
    const lists = context
      ? visibleLists(access, context.lists)
      : await getVisibleLists(access);
    const copies = await Promise.all(
      lists
        .flatMap(sourceCaches)
        .map(({ source, cacheKey }) =>
          findCachedMeta(
            cacheKey,
            type,
            id,
            source,
            context?.authorizations,
            onError,
          ),
        ),
    );
    const found = mergeSourceCatalogs(
      [copies.filter((copy) => copy !== null)],
      false,
    ).at(0);
    if (!found) return null;
    const [meta] = await withAccountDisplay(
      [toStremioMeta(found)],
      access.account,
      "detail",
    );
    return meta;
  } catch (error) {
    onError?.();
    console.error(
      `findMetaInAccountCache failed for ${access.account.id}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * Disconnect a Provider. The token is revoked, then the Connection goes in
 * one transaction with its detection history and the sync statuses of the
 * Source lists read through it (`deleteConnection`). Then their cached
 * Catalogs and the Connection's own R2 objects are deleted, so nothing
 * private stays served or stored; a failed deletion is logged. The other
 * Source lists of a merged List keep their cache and status.
 */
export async function disconnectProvider(
  accountId: string,
  provider: ProviderId,
) {
  const sources = (await getAccountLists(accountId)).flatMap((list) =>
    sourceCaches(list)
      .filter(
        ({ source }) =>
          source.provider === provider &&
          sourceRequiresConnection(source.provider, source.sourceRef),
      )
      .map(({ source, cacheKey }) => ({
        sourceRef: source.sourceRef,
        cacheKey,
        listId: list.id,
      })),
  );
  await deleteConnection(accountId, provider, sources);
  const cleanup = await Promise.allSettled([
    ...sources.map(({ cacheKey }) => deleteCachedList(cacheKey)),
    forgetConnectionObjects(accountId, provider),
    isTrackedNow(accountId).then((tracked) =>
      tracked ? undefined : deleteState(accountId),
    ),
  ]);
  for (const outcome of cleanup) {
    if (outcome.status === "rejected") {
      console.error(
        `Cleaning up after the ${provider} disconnect of ${accountId} failed:`,
        outcome.reason,
      );
    }
  }
}

const RECONNECT_READS = 10;

/**
 * After a new authorization: read the Source lists of the Account's Lists on
 * that Provider again, so their Catalogs and sync statuses follow the new
 * Connection at once instead of at the next stale read. The Provider's own
 * rate limiter paces the reads.
 */
export async function rereadConnectionLists(
  accountId: string,
  provider: ProviderId,
) {
  const reads = (await getAccountLists(accountId)).flatMap((list) =>
    sourceCaches(list)
      .filter(({ source }) => source.provider === provider)
      .map((read) => ({
        ...read,
        listId: list.id,
        digitalReleases: needsDigitalReleases(list),
      })),
  );
  await mapWithConcurrency(
    reads,
    RECONNECT_READS,
    async ({ source, cacheKey, listId, digitalReleases }) => {
      try {
        await refreshList(
          {
            accountId,
            listId,
            cacheKey,
            source: { provider: source.provider, sourceRef: source.sourceRef },
            allowConnection: true,
            policy: "prewarm",
            digitalReleases,
          },
          { supersede: true },
        ).promise;
      } catch (error) {
        console.error(
          `Failed to refresh list ${cacheKey} after connecting ${provider}:`,
          error instanceof Error ? error.message : error,
        );
      }
    },
  );
}
