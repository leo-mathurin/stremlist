import { catalogTiming, measureCatalog } from "../lib/catalog-timing";
import { watchVisibility } from "../services/watch/visibility";
import { isLocalizedLanguage } from "@stremlist/shared/metadata-language";
import { lookupSourceOf } from "../services/posters";
import { countCatalogFilters } from "@stremlist/shared/catalog-settings";
import type { TitleType } from "@stremlist/shared/constants";
import { defaultNewTitlesSettings } from "@stremlist/shared/manifest-catalogs";
import { queuedCatalogCopy } from "@stremlist/shared/provider-queue";
import {
  sourceProblemCopy,
  storedSourceNoun,
} from "@stremlist/shared/source-problems";
import { Hono } from "hono";
import type { Context } from "hono";
import { scheduleBackgroundTask } from "../lib/background";
import type { AccountContext } from "../services/account-context";
import {
  getAccountContext,
  isPublicContext,
} from "../services/account-context";
import { visibleLists } from "../services/accounts";
import {
  resolveCatalogSelection,
  filterCatalog,
} from "../services/catalog-filters";
import { parseCatalogId } from "../services/catalog-id";
import {
  getDetectedMetas,
  selectNewTitlesCatalog,
} from "../services/detections";
import {
  CATALOG_PAGE_SIZE,
  LARGE_CATALOG_SIZE,
} from "../services/catalog-pages";
import { warmNewTitles } from "../services/list-prewarm";
import {
  getListCatalog,
  HeldContextError,
  ListUnavailableError,
} from "../services/lists";
import { prefetchManifest } from "../services/list-cache";
import { sourceCaches, toStremioMeta } from "../services/merged-lists";
import {
  localizedTitlesForAccount,
  withAccountDisplay,
} from "../services/metadata";

const catalog = new Hono();

function buildUnavailableMeta(error: ListUnavailableError, type: TitleType) {
  const { title, fix } = sourceProblemCopy(
    error.provider,
    error.reason,
    storedSourceNoun(error.provider, error.sourceRef),
    error.sourceRef,
  );
  return {
    id: `stremlist:unavailable:${error.reason}`,
    type,
    name: `⚠️ ${title}`,
    description: fix,
    poster: null,
    posterShape: "poster",
    genres: [],
  };
}

function buildQueuedMeta(error: ListUnavailableError, type: TitleType) {
  const { title, description } = queuedCatalogCopy(error.provider);
  return {
    id: `stremlist:queued:${error.provider}`,
    type,
    name: title,
    description,
    poster: null,
    posterShape: "poster",
    genres: [],
  };
}

function catalogExtra(c: Context) {
  const url = new URL(c.req.url);
  return routeParam(c, "extra")
    ? new URLSearchParams(
        url.pathname
          .slice(url.pathname.lastIndexOf("/") + 1)
          .replace(/\.json$/u, ""),
      )
    : new URLSearchParams(url.search);
}

function parseSkip(extra: URLSearchParams) {
  const value = extra.get("skip");
  if (value === null || value === "") return 0;

  const skip = Number(value);
  return Number.isSafeInteger(skip) && skip >= 0 ? skip : null;
}

function routeParam(c: Context, name: string) {
  const params = c.req.param() as Record<string, string | undefined>;
  return params[name] ?? params[`${name}.json`];
}

function resolveCatalogTarget(
  context: AccountContext,
  parsedCatalog: NonNullable<ReturnType<typeof parseCatalogId>>,
  requestedType: "movie" | "series" | "mixed",
) {
  const { access } = context;
  const lists = visibleLists(access, context.lists);
  if (parsedCatalog.kind === "new-titles") {
    if (!access.account.newTitlesCatalog) return null;
    const settings =
      access.account.newTitlesSettings ?? defaultNewTitlesSettings(lists);
    const { type, preset } = parsedCatalog;
    if (
      settings.displayMode === "split"
        ? type === "mixed"
        : settings.displayMode !== type
    ) {
      return null;
    }
    if (preset && !settings.catalogSettings?.presets?.includes(preset)) {
      return null;
    }
    return { kind: "new-titles" as const, settings, type, preset };
  }
  const list =
    lists.find((candidate) => candidate.id === parsedCatalog.listId) ?? null;
  if (!list || (requestedType === "mixed" && list.displayMode !== "mixed")) {
    return null;
  }
  const { preset } = parsedCatalog;
  if (preset && !list.catalogSettings?.presets?.includes(preset)) {
    return null;
  }
  return { kind: "list" as const, list, preset };
}

/**
 * A "New titles" catalog or a hidden-watched filter reads more than a fresh
 * cached Catalog, so a held private context cannot answer it.
 */
function needsCurrentContext(
  context: AccountContext,
  target: NonNullable<ReturnType<typeof resolveCatalogTarget>>,
) {
  return (
    !isPublicContext(context) &&
    (target.kind === "new-titles" || !!target.list.catalogSettings?.hideWatched)
  );
}

/** Rejects with `HeldContextError` unless `held` is still the current context. */
function contextCheck(accountKey: string, held: AccountContext) {
  let check: Promise<void> | undefined;
  return () =>
    (check ??= (async () => {
      const current = getAccountContext(accountKey, { revalidate: true });
      if ((await current.catch(() => undefined)) !== held) {
        throw new HeldContextError(current);
      }
    })());
}

function serveCatalog(c: Context) {
  return answerCatalog(c);
}

/** `current` is set on the second and last try, after a `HeldContextError`. */
async function answerCatalog(
  c: Context,
  current?: Promise<AccountContext | null>,
): Promise<Response> {
  c.header("Cache-Control", "no-store");
  const timing = catalogTiming();
  const accountKey = c.req.param("accountKey");
  const requestedType = c.req.param("type");
  const catalogId = (routeParam(c, "id") ?? "").replace(/\.json$/u, "");
  try {
    if (!accountKey || !requestedType || !catalogId) {
      return c.json({ metas: [] });
    }

    if (
      requestedType !== "movie" &&
      requestedType !== "series" &&
      requestedType !== "mixed"
    ) {
      return c.json({ metas: [] });
    }

    const extra = catalogExtra(c);
    const filter = extra.get("genre");
    const skip = parseSkip(extra);
    if (skip === null) {
      return c.json({ metas: [] }, 400);
    }

    const parsedCatalog = parseCatalogId(catalogId);
    if (parsedCatalog?.type !== requestedType) {
      return c.json({ metas: [] });
    }

    if (timing)
      timing.mode =
        parsedCatalog.kind === "new-titles"
          ? "new"
          : extra.has("search")
            ? "search"
            : skip
              ? "page"
              : filter
                ? "filtered"
                : "first";
    let isHeld = false;
    const context = await (current ??
      getAccountContext(accountKey, {
        onHeld: () => {
          isHeld = true;
        },
        revalidateIf: (cached) => {
          const target = resolveCatalogTarget(
            cached,
            parsedCatalog,
            requestedType,
          );
          return !target || needsCurrentContext(cached, target);
        },
        whileValidating: (held) => {
          const target = resolveCatalogTarget(
            held,
            parsedCatalog,
            requestedType,
          );
          if (target?.kind !== "list") return;
          for (const { cacheKey } of sourceCaches(target.list)) {
            prefetchManifest(cacheKey);
          }
        },
      }));
    if (!context) {
      return c.json({ metas: [] });
    }
    const { access } = context;
    const viewer = access.via === "private" ? access.account.id : null;
    const target = resolveCatalogTarget(context, parsedCatalog, requestedType);
    if (!target) {
      return c.json({ metas: [] });
    }

    if (target.kind === "new-titles") {
      if (extra.has("search")) {
        return c.json({ metas: [] });
      }
      const { settings, type, preset } = target;
      const metas = selectNewTitlesCatalog(
        await getDetectedMetas(access, undefined, context),
        settings,
        { type, preset: preset ?? null },
        access.account.id,
      );
      const { hidden } = await watchVisibility(
        viewer,
        settings.catalogSettings?.hideWatched,
        metas,
      );
      if (timing) {
        timing.result = "ok";
        timing.cache = "ready";
        timing.cacheDetail = "ready";
        timing.provider = "new";
        timing.merged = false;
        timing.shared = false;
        timing.large = metas.length >= LARGE_CATALOG_SIZE;
      }
      return c.json({
        metas: await withAccountDisplay(
          metas
            .filter((meta) => !hidden.has(meta.id))
            .slice(skip, skip + CATALOG_PAGE_SIZE)
            .map(toStremioMeta),
          access.account,
        ),
      });
    }

    const { list, preset } = target;
    const selection = resolveCatalogSelection(
      list.sortOption,
      list.catalogSettings,
      filter,
      preset,
    );

    const catalogType: TitleType | "mixed" = requestedType;
    const search = extra.get("search");
    const earlyPage =
      !skip &&
      !list.catalogSettings?.hideWatched &&
      search === null &&
      selection.filters.every(
        (settings) => countCatalogFilters(settings) === 0,
      ) &&
      !access.account.newTitlesCatalog &&
      selection.sort.by === "added_at" &&
      !("tieBreak" in selection.sort)
        ? {
            type: catalogType,
            reverse: selection.sort.order === "desc",
          }
        : undefined;
    const personalize =
      isLocalizedLanguage(access.account.metadataLanguage) ||
      !!lookupSourceOf(access.account);
    let published: Promise<void> | undefined;
    const listData = await getListCatalog(list, {
      earlyPage,
      overlapPublish: personalize,
      keepSourceDates: true,
      onPublishing:
        personalize || earlyPage
          ? (done, deferred) => {
              scheduleBackgroundTask(() => done);
              if (!deferred) published = done;
            }
          : undefined,
      accountId: access.account.id,
      sort: selection.sort,
      allowConnection: access.via === "private",
      policy: "catalog",
      onNewTitles: warmNewTitles(list, access.account, viewer),
      authorizations: context.authorizations,
      confirmContext: isHeld ? contextCheck(accountKey, context) : undefined,
    });

    const filteredMetas = filterCatalog(
      requestedType === "mixed"
        ? listData.metas
        : listData.metas.filter((item) => item.type === requestedType),
      selection.filters,
    );
    const { hidden } = await watchVisibility(
      viewer,
      list.catalogSettings?.hideWatched,
      filteredMetas,
    );
    const unwatched = filteredMetas.filter((t) => !hidden.has(t.id));
    const localizedNames = search?.trim()
      ? await localizedTitlesForAccount(unwatched, access.account)
      : undefined;
    const matchingMetas =
      search === null
        ? unwatched
        : filterCatalog(unwatched, [], search, localizedNames);
    const display = withAccountDisplay(
      matchingMetas.slice(skip, skip + CATALOG_PAGE_SIZE).map((meta) => {
        const item = toStremioMeta(meta);
        const name = localizedNames?.get(item.id);
        return name ? { ...item, name } : item;
      }),
      access.account,
    );

    const [metas] = await Promise.all([display, published]);

    if (timing) timing.result = "ok";
    if (
      isPublicContext(context) &&
      !listData.stale &&
      !list.catalogSettings?.hideWatched &&
      !access.account.rpdbApiKey
    ) {
      c.header(
        "Vercel-CDN-Cache-Control",
        "public, s-maxage=30, stale-while-revalidate=60",
      );
    }
    return c.json({ metas });
  } catch (err) {
    if (err instanceof HeldContextError) return answerCatalog(c, err.current);
    if (err instanceof ListUnavailableError && err.hasInformationCard) {
      if (timing) timing.result = err.queued ? "queued" : "unavailable";
      if (catalogExtra(c).has("search")) {
        return c.json({ metas: [] });
      }
      const titleType = requestedType === "series" ? "series" : "movie";
      return c.json({
        metas: [
          err.queued
            ? buildQueuedMeta(err, titleType)
            : buildUnavailableMeta(err, titleType),
        ],
      });
    }

    console.error(
      "Error serving catalog",
      err instanceof Error ? err.message : err,
    );
    return c.json({ metas: [] }, 500);
  }
}

catalog.get(
  "/:accountKey/catalog/:type/:id/:extra.json",
  measureCatalog,
  serveCatalog,
);
catalog.get(
  "/:accountKey/catalog/:type/:id.json",
  measureCatalog,
  serveCatalog,
);

export default catalog;
