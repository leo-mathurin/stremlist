import { catalogTiming } from "../lib/catalog-timing";
import type { TitleType } from "@stremlist/shared/constants";
import type { MergeableList } from "@stremlist/shared/list-merge";
import type { ProviderId, SourceId } from "@stremlist/shared/providers";
import {
  PROVIDERS,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import type { ConfigList } from "@stremlist/shared/stremio.types";
import { assertLetterboxdNotHalted } from "../providers/letterboxd-gate";
import {
  canPreparePage,
  CATALOG_PAGE_SIZE,
  LARGE_CATALOG_SIZE,
} from "./catalog-pages";
import { scheduleBackgroundTask } from "../lib/background";
import type {
  QueuePolicy,
  ReadPriority,
  ReadQueue,
} from "../providers/read-priority";
import { readQueue, withReadPriority } from "../providers/read-priority";
import { getProvider, isProviderEnabled } from "../providers/registry";
import type {
  ProviderAdapter,
  ProviderContext,
  SourceEntry,
  SourceSnapshot,
} from "../providers/types";
import {
  ConnectionExpiredError,
  SourceBusyError,
  SourceUnavailableError,
} from "../providers/types";
import { isRecentMovie, withDigitalReleases } from "../titles/digital-release";
import { createEnrichmentSession } from "../titles/enrich";
import { DEFAULT_RESOLVE_BUDGET_MS, resolveEntries } from "../titles/resolver";
import type { AccountAccess } from "./accounts";
import {
  getAccountLists,
  getVisibleLists,
  markAccountFetched,
  visibleLists,
} from "./accounts";
import { forgetConnectionObjects } from "./actions";
import type { CatalogSort } from "./catalog-sort";
import { sortCatalog } from "./catalog-sort";
import type { KnownAuthorizations } from "./connection-identity";
import { isCurrentConnection } from "./connection-identity";
import { deleteConnection, getConnectionAccess } from "./connections";
import type { OwnedConnectionAccess } from "./connections";
import { recordSynchronization } from "./detections";
import { withAccountDisplay } from "./metadata";
import {
  deleteCachedList,
  readFirstPage,
  storeFirstPage,
  findCachedMeta,
  rememberPageMetas,
  readRankedMetas,
  getCachedList,
  canOverlapCatalogRead,
  getCachedListMeta,
  isNewCatalog,
  getCachedSortedPage,
  onCachedListDeleted,
  writeCachedList,
} from "./list-cache";
import type { SourceCatalogData, SourceMeta } from "./list-cache";
import {
  cancelImdbBackgroundRefresh,
  IMDB_STALE_REVALIDATE_MAX_AGE_MS,
  isPublicImdbStaleRefreshSource,
  isWithinImdbStaleWindow,
  revalidatePublicImdbSource,
  scheduleImdbBackgroundRefresh,
} from "./imdb-stale-refresh";
import { preparedSortKey } from "./sorted-pages";
import type { PreparedSortKey } from "./sorted-pages";
import {
  mergeListCatalogs,
  mergeSourceCatalogs,
  sourceCaches,
  toFilterableMeta,
  toStremioMeta,
  withLinkBack,
} from "./merged-lists";
import { FIRST_CATALOG_PAGE_SIZE } from "./imdb-scraper";
import { readImdbSortedPage } from "./imdb-sorted-page";
import {
  beforeImdbSnapshot,
  forgetPublicImdbSource,
  readCatalogSource,
  sourceAccess,
} from "./public-source-reads";
import { listReadQueueMark } from "./read-queue";
import type { RefreshOutcome } from "./sync-status";
import { recordRefreshOutcome, trackCatalogPublication } from "./sync-status";
import { deleteState } from "./watch/state";
import { isTrackedNow } from "./watch/tracking";

const RESUME_RESOLUTION_MS = 2 * 60_000;
const CATALOG_WAIT_MS = 8_000;
const QUEUED_CATALOG_WAIT_MS = 10_000;
const CONTINUATION_WAIT_MS = 200_000;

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

interface CatalogPrefix {
  transient?: boolean;
  reverse?: boolean;
  type: TitleType;
  limit: number;
}

/** How a request reads the Lists of an Account. */
export interface ListRead {
  onPublishing?: (done: Promise<void>) => void;
  earlyPage?: boolean;
  ensureHistory?: boolean;
  onNewTitles?: (metas: SourceMeta[]) => void;
  accountId: string;
  sort: CatalogSort;
  /** Up to the end of the requested page, before any offset is applied. */
  prefix?: CatalogPrefix;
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
type ReadableList = MergeableList & { id: string };

interface SourceRead extends Omit<ListRead, "sort"> {
  source: SourceId;
  listId: string;
  cacheKey: string;
  priority?: ReadPriority;
  missingManifest?: boolean;
  queue?: Partial<QueuePolicy>;
  revalidateSource?: boolean;
  backgroundWrite?: "create" | "replace";
  firstSort?: { type: TitleType; sort: CatalogSort };
  sortedPage?: {
    type: TitleType;
    sortKey: PreparedSortKey;
  };
}

interface FreshList {
  partial?: boolean;
  data: SourceCatalogData;
  cachedAt: Date;
  generation: string | null;
  interrupted: boolean;
  ticket: string | null;
}

interface PreparedList extends FreshList {
  publication?: Promise<FreshList>;
}

interface InFlightRefresh {
  prepared: Promise<PreparedList>;
  promise: Promise<FreshList>;
  policy: SourceRead["policy"];
  controller: AbortController;
  sharedByForeground?: boolean;
}

const inFlightRefreshes = new Map<string, InFlightRefresh>();
const EARLY_PAGE_REFRESH_LIMIT = 24;
const catalogWrites = new Map<string, PreparedList>();
onCachedListDeleted(cancelImdbBackgroundRefresh);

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

async function previousMetas(config: SourceId & { cacheKey?: string }) {
  const previous = new Map<string, SourceMeta>();
  const cached = config.cacheKey
    ? await getCachedList(config.cacheKey, config)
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
  partial?: boolean;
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

interface CatalogBuild extends SourceId {
  cacheKey?: string;
  resolveBudgetMs?: number;
  prefix?: CatalogPrefix;
}

/** A prefix is only for this response. Never publish it as a synchronization. */
export async function buildCatalog(
  adapter: ProviderAdapter,
  config: CatalogBuild,
  ctx: ProviderContext,
) {
  const requested = config.prefix;
  let partial: BuiltCatalog | undefined;
  let remaining = config.resolveBudgetMs ?? DEFAULT_RESOLVE_BUDGET_MS;
  const prefix =
    requested && requested.limit > 0
      ? {
          reverse: requested.reverse,
          type: requested.type,
          limit: requested.limit,
          minimum: requested.limit,
          async accept(entries: SourceEntry[]) {
            const count = this.minimum;
            const selected =
              adapter.id === "imdb"
                ? entries
                    .filter((entry) => entry.meta?.type === requested.type)
                    .slice(0, requested.limit)
                : entries.slice(0, count);
            if (adapter.id === "imdb" && selected.length < requested.limit) {
              this.minimum = entries.length + 1;
              return false;
            }
            if (requested.reverse) selected.reverse();
            const start = Date.now();
            const built = await buildSnapshot(
              adapter,
              { ...config, resolveBudgetMs: remaining },
              {
                entries: selected,
                complete: false,
              },
            );
            remaining = Math.max(0, remaining - (Date.now() - start));
            const visible = built.data.metas.filter(
              (meta) => meta.type === requested.type,
            ).length;
            if (visible >= requested.limit && built.deferred === 0) {
              partial = { ...built, partial: true };
              return true;
            }
            this.minimum =
              visible && !built.deferred
                ? Math.max(
                    count * 2,
                    Math.ceil((count * requested.limit) / visible),
                  )
                : Infinity;
            return false;
          },
        }
      : undefined;
  const context = prefix ? { ...ctx, prefix } : ctx;
  const { cacheKey } = config;
  const snapshot = cacheKey
    ? await readCatalogSource(adapter, config.sourceRef, context, () =>
        purgeImdbCatalog(cacheKey, config.sourceRef),
      )
    : await adapter.fetchSource(config.sourceRef, context);
  while (
    !partial &&
    adapter.id !== "imdb" &&
    prefix &&
    snapshot.entries.length > prefix.minimum
  ) {
    await prefix.accept(snapshot.entries);
  }
  return (
    partial ??
    buildSnapshot(
      adapter,
      { ...config, prefix: undefined, resolveBudgetMs: remaining },
      snapshot,
    )
  );
}

export async function buildSnapshot(
  adapter: ProviderAdapter,
  config: CatalogBuild,
  snapshot: BuiltCatalog["snapshot"],
) {
  if (snapshot.entries.every((entry) => entry.meta)) {
    const metas = snapshot.entries.flatMap((entry) =>
      entry.meta ? [toSourceMeta(entry.meta, entry, config.provider)] : [],
    );
    return {
      data: {
        metas:
          !config.prefix && metas.some((meta) => isRecentMovie(meta))
            ? await addDigitalReleases(metas, await previousMetas(config))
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

  const previousSource = config.cacheKey
    ? previousMetas(config)
    : new Map<string, SourceMeta>();
  const missingMetaCount = snapshot.entries.reduce(
    (count, entry) => count + (entry.meta ? 0 : 1),
    0,
  );
  const enrichment = createEnrichmentSession(previousSource, {
    expectedCount: missingMetaCount,
  });

  let resolvedResult: Awaited<ReturnType<typeof resolveEntries>>;
  try {
    resolvedResult = await resolveEntries(adapter, snapshot.entries, {
      budgetMs: config.resolveBudgetMs ?? DEFAULT_RESOLVE_BUDGET_MS,
      bulk: Boolean(config.prefix && !snapshot.complete),
      onResolved: (batch) => {
        const toEnrich: { imdbId: string; type?: "movie" | "series" }[] = [];
        for (const { imdbId, entry } of batch) {
          if (!entry.meta) toEnrich.push({ imdbId, type: entry.type });
        }
        if (toEnrich.length > 0) enrichment.enqueue(toEnrich);
      },
    });
  } catch (error) {
    enrichment.cancel();
    if (previousSource instanceof Promise) {
      void previousSource.catch(() => undefined);
    }
    throw error;
  }

  const { resolved, unresolvedEntries, deferred } = resolvedResult;
  const previous = await previousSource;
  const enriched = await enrichment.finish(
    resolved
      .filter(({ entry }) => !entry.meta)
      .map(({ imdbId, entry }) => ({ imdbId, type: entry.type })),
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

  if (config.cacheKey && unknown > 0 && enrichment.failed) {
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
      metas: config.prefix ? metas : await addDigitalReleases(metas, previous),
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
        fetchedAt &&
          read.policy === "catalog" &&
          !read.backgroundWrite &&
          read.priority === "interactive" &&
          cacheKey === read.listId &&
          !adapter.queuedReads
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
    const ctx = await providerContext(
      source,
      read.allowConnection ? read.accountId : null,
    );
    connection = ctx.connection;
    built = await withReadPriority(
      read.priority ?? "interactive",
      () =>
        buildCatalog(
          adapter,
          {
            ...source,
            cacheKey,
            resolveBudgetMs: rules.resolveBudgetMs,
            prefix: read.prefix,
          },
          read.policy === "manual" || read.revalidateSource
            ? { ...ctx, forceRefresh: true }
            : ctx,
        ),
      queue,
    ).catch((error: unknown) => {
      throw ctx.connectionError ?? error;
    });
  } catch (error) {
    if (!(error instanceof SourceBusyError))
      await record({ kind: "failed", problem: sourceProblemReason(error) });
    throw error;
  }

  if (connection && !(await isCurrentConnection(connection.identity))) {
    throw new ConnectionExpiredError(source.provider);
  }
  const { data, deferred } = built;
  const cachedAt = new Date();
  const interrupted = built.snapshot.interrupted === true;
  const resume = { interrupted, ticket: queue.ticket };
  if (signal.aborted || built.partial) {
    if (
      !signal.aborted &&
      !connection &&
      !interrupted &&
      !built.withoutMetadata &&
      !built.unresolvedEntries.length &&
      read.prefix?.limit === CATALOG_PAGE_SIZE &&
      !read.prefix.transient &&
      canPreparePage(source)
    ) {
      const { type, reverse } = read.prefix;
      const matching = data.metas.filter((meta) => meta.type === type);
      const metas = reverse
        ? matching.slice(-CATALOG_PAGE_SIZE)
        : matching.slice(0, CATALOG_PAGE_SIZE);
      if (metas.length === CATALOG_PAGE_SIZE)
        scheduleBackgroundTask(() =>
          storeFirstPage(cacheKey, source, type, startedAt.getTime(), metas, {
            reverse,
          }),
        );
    }
    if (!signal.aborted && !connection)
      rememberPageMetas(cacheKey, source, data.metas);
    return {
      data,
      cachedAt,
      partial: built.partial,
      generation: null,
      ...resume,
    };
  }
  const initial =
    !!read.onPublishing &&
    !connection &&
    !interrupted &&
    built.snapshot.complete &&
    !deferred &&
    data.metas.length > 0 &&
    (!read.earlyPage ||
      (data.metas.length <= FIRST_CATALOG_PAGE_SIZE &&
        inFlightRefreshes.size <= EARLY_PAGE_REFRESH_LIMIT)) &&
    !read.backgroundWrite &&
    !read.revalidateSource &&
    read.priority === "interactive" &&
    read.missingManifest;
  const publish = async () => {
    const createOnly =
      read.backgroundWrite === "create" || (initial && read.earlyPage);
    const conditional = read.backgroundWrite || createOnly;
    let storedAt = built.snapshot.fetchedAt ?? cachedAt.getTime();
    if (deferred > 0 || interrupted) {
      const age = Math.max(
        freshnessOf(adapter, source.sourceRef) - RESUME_RESOLUTION_MS,
        0,
      );
      storedAt = Math.min(storedAt, cachedAt.getTime() - age);
    }
    const syncHistory = async () => {
      if (!signal.aborted && built.snapshot.complete) {
        await recordSynchronization(
          { ...source, accountId: read.accountId, listId: read.listId },
          adapter,
          built.snapshot.entries,
          built.imdbIds,
          {
            startedAt,
            connectionUser: connection?.username ?? null,
            onAdded: read.onNewTitles
              ? (ids) => {
                  if (!signal.aborted)
                    read.onNewTitles?.(
                      data.metas.filter((meta) => ids.has(meta.id)),
                    );
                }
              : undefined,
          },
        );
      }
    };

    const save = async () => {
      let generation: string | null = null;
      const started = performance.now();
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
            initialShuffleSeed:
              source.provider === "imdb" &&
              canPreparePage(source) &&
              cacheKey === read.listId
                ? cacheKey
                : undefined,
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
            deferred: !!createOnly,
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
  if (
    (!read.prefix && !initial) ||
    connection ||
    !built.snapshot.complete ||
    deferred > 0
  )
    return publish();
  const key = JSON.stringify([cacheKey, source.provider, source.sourceRef]);
  const pending = catalogWrites.get(key);
  if (pending) return initial ? pending : (pending.publication ?? pending);
  const publication = publish().finally(() => catalogWrites.delete(key));
  const prepared = { data, cachedAt, generation: null, ...resume, publication };
  catalogWrites.set(key, prepared);
  if (!initial) return publication;
  return prepared;
}

function refreshList(
  read: SourceRead,
  {
    supersede = false,
    signal,
  }: { supersede?: boolean; signal?: AbortSignal } = {},
) {
  const baseKey = `${read.cacheKey}:${read.source.provider}:${read.source.sourceRef}:${read.allowConnection ? "c" : "p"}`;
  const key = read.prefix
    ? `${baseKey}:${read.prefix.type}:${read.prefix.limit}:${read.prefix.reverse ? "desc" : "asc"}`
    : baseKey;
  const existing = inFlightRefreshes.get(key);
  const revalidate = read.policy === "manual" && existing?.policy !== "manual";
  if (existing && !supersede && !revalidate) {
    if (!read.backgroundWrite) existing.sharedByForeground = true;
    return existing;
  }
  existing?.controller.abort();

  const controller = new AbortController();
  const onExternalAbort = () => {
    if (!refresh.sharedByForeground) controller.abort();
  };
  if (signal && read.backgroundWrite) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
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
  return refresh;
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
          sortedPage: undefined,
          authorizations: undefined,
          priority: "background",
          prefix: undefined,
          backgroundWrite: current ? "replace" : "create",
        },
        { signal },
      ).promise;
    },
    onRevoked: () => purgeImdbCatalog(cacheKey, source.sourceRef),
  });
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
        authorizations: undefined,
        policy: "prewarm",
        prefix: undefined,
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

function contentGeneration(listId: string, data: SourceCatalogData) {
  return `${listId}:${data.metas.map((meta) => `${meta.type}:${meta.id}`).join(",")}`;
}

function present(
  data: SourceCatalogData,
  sort: CatalogSort,
  generation: string,
) {
  return {
    metas: sortCatalog(data.metas, sort, generation).map(toFilterableMeta),
  };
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
  preSortedPage?: boolean;
}

async function readSourceCatalog(read: SourceRead) {
  if (read.policy !== "catalog") return loadSourceCatalog(read);
  const wait = getProvider(read.source.provider).queuedReads
    ? QUEUED_CATALOG_WAIT_MS
    : CATALOG_WAIT_MS;
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(deadline.resolve, wait, null);
  const work = loadSourceCatalog(read, () => clearTimeout(timer));
  try {
    const catalog = await Promise.race([work, deadline.promise]);
    if (catalog) return catalog;
    scheduleBackgroundTask(async () => {
      const { readAt } = await work;
      if (readAt)
        await markAccountFetched(read.accountId, readAt, { throttle: true });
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

function refreshQueuedCatalog(read: SourceRead) {
  const refresh = refreshList({
    ...read,
    sortedPage: undefined,
    authorizations: undefined,
    priority: "background",
    prefix: undefined,
  });
  scheduleBackgroundTask(async () => {
    try {
      await refresh.promise;
    } catch (error) {
      if (error instanceof SourceBusyError) return;
      if (await forgetRevokedCatalog(read.source, read.cacheKey, error)) return;
      throw error;
    }
  });
}

async function purgeImdbCatalog(cacheKey: string, ref: string) {
  forgetPublicImdbSource(ref);
  await deleteCachedList(cacheKey).catch((error: unknown) => {
    console.error("Could not clear the revoked IMDb catalog", error);
  });
}

const imdbFailureReports = new WeakMap<object, Map<string, Promise<void>>>();

async function loadSourceCatalog(read: SourceRead, onServable?: () => void) {
  const { source, cacheKey } = read;
  const rules = READ_POLICIES[read.policy];
  const adapter = getProvider(source.provider);
  const freshnessMs = freshnessOf(adapter, source.sourceRef);
  const queued = adapter.queuedReads === true && read.policy === "catalog";
  const pageType =
    read.policy === "catalog" &&
    read.prefix?.limit === CATALOG_PAGE_SIZE &&
    !read.prefix.transient &&
    canPreparePage(source)
      ? read.prefix.type
      : null;
  let servable = false;
  let revalidateSource = false;
  let firstRanking = false;
  let missingManifest = false;
  if (!rules.forceFresh) {
    const publicImdb =
      read.policy === "catalog" &&
      !rules.noCacheFallback &&
      isPublicImdbStaleRefreshSource(source);
    const manifest =
      pageType || publicImdb
        ? await getCachedListMeta(cacheKey, source, read.authorizations)
        : null;
    missingManifest = publicImdb && !manifest && isNewCatalog(cacheKey);
    const at = manifest?.cachedAt.getTime();
    const stale = at !== undefined && at > 0 && Date.now() - at >= freshnessMs;
    const timing = catalogTiming();
    if (
      timing &&
      read.cacheKey === read.listId &&
      (manifest || isNewCatalog(cacheKey))
    ) {
      timing.cache = manifest ? (stale || !at ? "expired" : "ready") : "cold";
      if (manifest) timing.large = manifest.metaCount >= LARGE_CATALOG_SIZE;
    }
    const validate =
      publicImdb &&
      manifest &&
      !manifest.hasConnection &&
      isWithinImdbStaleWindow(manifest.cachedAt.getTime(), freshnessMs);

    if (pageType && (isNewCatalog(cacheKey) || (stale && queued))) {
      const page = await readFirstPage(
        cacheKey,
        source,
        pageType,
        freshnessMs,
        at ?? 0,
        read.prefix?.reverse,
      );
      if (page && (manifest || isNewCatalog(cacheKey))) {
        if (source.provider === "letterboxd" && !manifest?.metaCount) {
          try {
            await assertLetterboxdNotHalted();
          } catch (error) {
            throw new ListUnavailableError(
              source,
              sourceProblemReason(error),
              "Letterboxd halted",
            );
          }
        }
        onServable?.();
        if (manifest && queued) refreshQueuedCatalog(read);
        if (missingManifest)
          schedulePublicImdbBackgroundRefresh(read, freshnessMs);
        return {
          data: page,
          generation: contentGeneration(cacheKey, page),
          readAt: null,
        };
      }
    }

    const allowStale =
      validate || (queued && !pageType && !rules.noCacheFallback);
    let revoked = false;
    const loadCache = async () => {
      if (read.sortedPage) {
        const page = await getCachedSortedPage(
          cacheKey,
          read.sortedPage.type,
          read.sortedPage.sortKey,
          {
            source,
            authorizations: read.authorizations,
            freshnessMs: allowStale ? undefined : freshnessMs,
            requireNonZeroCachedAt: true,
            ...(validate && {
              maxAgeMs: IMDB_STALE_REVALIDATE_MAX_AGE_MS,
              excludeConnection: true,
            }),
          },
        );
        if (page) return { page, cached: null };
      }
      const cached = revoked
        ? null
        : await getCachedList(
            cacheKey,
            source,
            read.authorizations,
            publicImdb,
          );
      return { page: null, cached };
    };

    const loading = validate && canOverlapCatalogRead() ? loadCache() : null;
    const validation = validate
      ? await revalidatePublicImdbSource(adapter, source.sourceRef)
      : null;
    if (validation && validation.status !== "public") {
      const reason =
        validation.status === "revoked" ? validation.reason : "unavailable";
      revoked = reason !== "unavailable";
      const reports =
        imdbFailureReports.get(validation) ?? new Map<string, Promise<void>>();
      let pending = reports.get(cacheKey);
      if (!pending) {
        pending = Promise.all([
          revoked ? purgeImdbCatalog(cacheKey, source.sourceRef) : undefined,
          recordRefreshOutcome(
            { ...source, listId: read.listId },
            { kind: "failed", problem: reason },
            null,
          ),
        ]).then(() => undefined);
        reports.set(cacheKey, pending);
        imdbFailureReports.set(validation, reports);
      }
      await pending;
      if (revoked)
        throw new ListUnavailableError(source, reason, "IMDb access revoked");
    }

    const scheduleIfStale = (cachedAt: Date) => {
      onServable?.();
      if (Date.now() - cachedAt.getTime() < freshnessMs) return;
      if (validation?.status === "public")
        schedulePublicImdbBackgroundRefresh(read, freshnessMs);
      else if (queued) refreshQueuedCatalog(read);
    };
    const { page, cached } = await (loading ?? loadCache());
    if (page) {
      scheduleIfStale(page.cachedAt);
      return {
        data: { metas: page.metas },
        generation: page.generation,
        readAt: null,
        preSortedPage: true,
      };
    }
    firstRanking = !cached && missingManifest;
    revalidateSource =
      cached?.cachedAt.getTime() === 0 ||
      (publicImdb && !cached && !manifest && !missingManifest);
    servable = !rules.noCacheFallback && (cached?.data.metas.length ?? 0) > 0;
    if (cached && cached.data.metas.length > 0 && !revalidateSource) {
      const age = Date.now() - cached.cachedAt.getTime();
      if (
        age < freshnessMs ||
        (queued && servable) ||
        (validation && age <= IMDB_STALE_REVALIDATE_MAX_AGE_MS)
      ) {
        scheduleIfStale(cached.cachedAt);
        return {
          data: cached.data,
          generation: cached.shuffleSeed ?? cached.generation,
          readAt: null,
        };
      }
    }
    if (validation?.status === "unavailable") {
      throw new ListUnavailableError(
        source,
        "unavailable",
        "IMDb is unavailable and the cache is missing",
      );
    }
    if (servable) onServable?.();
  }

  try {
    if (
      firstRanking &&
      read.firstSort &&
      source.provider === "imdb" &&
      canPreparePage(source)
    ) {
      const { type, sort } = read.firstSort;
      const ranking = JSON.stringify([type, sort]);
      const page = await beforeImdbSnapshot(
        source.sourceRef,
        async () => {
          const metas = readRankedMetas(cacheKey, source, ranking);
          if (metas) return { metas, readAt: null };
          const sorted = await readImdbSortedPage(
            source.sourceRef,
            type,
            sort,
            cacheKey,
          );
          return sorted ? { metas: sorted.metas, readAt: new Date() } : null;
        },
        adapter,
      );
      if (page) {
        if (page.readAt)
          rememberPageMetas(cacheKey, source, page.metas, ranking);
        if (read.ensureHistory || !page.readAt)
          schedulePublicImdbBackgroundRefresh(read, freshnessMs);
        return {
          data: { metas: page.metas },
          generation: cacheKey,
          readAt: page.readAt,
          preSortedPage: true,
        };
      }
    }
    const refresh = refreshList({
      ...read,
      authorizations: undefined,
      priority: servable ? "background" : "interactive",
      revalidateSource,
      missingManifest,
      prefix: servable || revalidateSource ? undefined : read.prefix,
    });
    if (queued) continueInBackground(read, refresh);
    const fresh: PreparedList = await (read.onPublishing
      ? refresh.prepared
      : refresh.promise);
    if (missingManifest && read.ensureHistory && fresh.partial)
      schedulePublicImdbBackgroundRefresh(read, freshnessMs);
    if (fresh.publication && read.onPublishing) {
      const done = refresh.promise.then(({ cachedAt }) =>
        markAccountFetched(read.accountId, cachedAt, { throttle: true }),
      );
      trackCatalogPublication(read.listId, done);
      read.onPublishing(done);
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
      if (read.sortedPage) {
        const fallbackPage = await getCachedSortedPage(
          cacheKey,
          read.sortedPage.type,
          read.sortedPage.sortKey,
          { source },
        );
        if (fallbackPage) {
          return {
            data: { metas: fallbackPage.metas },
            generation: fallbackPage.generation,
            readAt: null,
            preSortedPage: true,
          };
        }
      }
      const cached = await getCachedList(cacheKey, source);
      if (cached && cached.data.metas.length > 0) {
        return {
          data: cached.data,
          generation: cached.shuffleSeed ?? cached.generation,
          readAt: null,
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

function sourcePrefix(
  source: SourceId,
  prefix: CatalogPrefix | undefined,
  order: CatalogSort["order"],
) {
  if (!prefix) return undefined;
  if (order === "desc")
    return source.provider === "imdb" && canPreparePage(source)
      ? { ...prefix, reverse: true }
      : undefined;
  if (source.provider === "letterboxd" && source.sourceRef.startsWith("users/"))
    return prefix;
  return sourceAccess(source.provider, source.sourceRef) === "public"
    ? prefix
    : undefined;
}

/**
 * The Titles of a List, sorted, with the posters of their metadata: the
 * caller applies the Account's poster settings (`withAccountDisplay`) to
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
  const requested = singleCatalog ? read.prefix : undefined;
  const prefix =
    read.sort.by === "added_at" && !read.sort.tieBreak ? requested : undefined;
  const first = requested?.limit === CATALOG_PAGE_SIZE ? requested : undefined;
  const sortKey = first && preparedSortKey(read.sort);
  const firstSort =
    first && read.sort.by !== "added_at"
      ? { type: first.type, sort: read.sort }
      : undefined;
  const sortedPage =
    first && sortKey ? { type: first.type, sortKey } : undefined;
  const results = await Promise.allSettled(
    sources.map(({ source, cacheKey }) =>
      readSourceCatalog({
        accountId: read.accountId,
        allowConnection: read.allowConnection,
        policy: read.policy,
        onNewTitles: read.onNewTitles,
        earlyPage: read.earlyPage,
        ensureHistory: read.ensureHistory,
        onPublishing:
          singleCatalog &&
          isPublicImdbStaleRefreshSource(source) &&
          read.sort.by !== "random" &&
          read.sort.tieBreak?.by !== "random"
            ? read.onPublishing
            : undefined,
        listId: list.id,
        source: { provider: source.provider, sourceRef: source.sourceRef },
        cacheKey,
        queueDeadline: read.queueDeadline,
        prefix: sourcePrefix(source, prefix, read.sort.order),
        sortedPage,
        firstSort,
        authorizations: read.authorizations,
      }),
    ),
  );
  const catalogs: SourceCatalog[] = [];
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") catalogs.push(result.value);
    else failures.push(result.reason);
  }
  if (read.policy === "catalog" && catalogs.length === 0) {
    throw (
      failures.find(
        (error) =>
          !(error instanceof ListUnavailableError && error.hasInformationCard),
      ) ?? failures[0]
    );
  }
  if (catalogs.length === 0 || (rules.noCacheFallback && failures.length > 0)) {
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
  if (catalogs.length === 1 && catalogs[0].preSortedPage) {
    return {
      metas: catalogs[0].data.metas.map(toFilterableMeta),
    };
  }
  if (prefix) {
    const source = catalogs[0].data.metas;
    const metas = [];
    const reverse = read.sort.order === "desc";
    for (let i = 0; i < source.length && metas.length < prefix.limit; i++) {
      const meta = source[reverse ? source.length - 1 - i : i];
      if (meta.type === prefix.type) metas.push(toFilterableMeta(meta));
    }
    return { metas };
  }
  return present(
    {
      metas: mergeListCatalogs(
        list,
        catalogs.map((catalog) => catalog.data.metas),
      ),
    },
    read.sort,
    catalogs.map((catalog) => catalog.generation).join("|"),
  );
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
          findCachedMeta(cacheKey, type, id, source, context?.authorizations),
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

/**
 * After a new authorization: read the Source lists of the Account's Lists on
 * that Provider again, so their Catalogs and sync statuses follow the new
 * Connection at once instead of at the next stale read.
 */
export async function rereadConnectionLists(
  accountId: string,
  provider: ProviderId,
) {
  for (const list of await getAccountLists(accountId)) {
    for (const { source, cacheKey } of sourceCaches(list)) {
      if (source.provider !== provider) continue;
      try {
        await refreshList(
          {
            accountId,
            listId: list.id,
            cacheKey,
            source: { provider: source.provider, sourceRef: source.sourceRef },
            allowConnection: true,
            policy: "prewarm",
          },
          { supersede: true },
        ).promise;
      } catch (error) {
        console.error(
          `Failed to refresh list ${cacheKey} after connecting ${provider}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }
}
