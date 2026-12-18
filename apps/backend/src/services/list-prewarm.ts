import { parseSortOption } from "@stremlist/shared/constants";
import { listSources } from "@stremlist/shared/list-merge";
import type { MetadataLanguage } from "@stremlist/shared/metadata-language";
import {
  DEFAULT_METADATA_LANGUAGE,
  isLocalizedLanguage,
  isMetadataLanguage,
} from "@stremlist/shared/metadata-language";
import {
  DEFAULT_POSTER_SOURCE,
  isPosterSource,
} from "@stremlist/shared/poster";
import type { ConfigList } from "@stremlist/shared/stremio.types";
import { randomUUID } from "node:crypto";
import { scheduleBackgroundTask } from "../lib/background";
import { limitConcurrency } from "../lib/concurrency";
import type { SourceMeta } from "./list-cache";
import { supabase } from "../lib/supabase";
import { withReadPriority } from "../providers/read-priority";
import { findPosters } from "../titles/title-posters";
import { findTranslations } from "../titles/title-translations";
import { getAccountLists } from "./accounts";
import { filterCatalog } from "./catalog-filters";
import { CATALOG_PAGE_SIZE } from "./catalog-pages";
import { ensureSortedPagesPrepared } from "./list-cache";
import { getListCatalog } from "./lists";
import type { PosterSettings } from "./posters";
import { lookupSourceOf } from "./posters";
import { watchVisibility } from "./watch/visibility";

type PrewarmSettings = PosterSettings & {
  metadataLanguage?: MetadataLanguage;
};

const PREWARM_SOURCES = 10;
const PREWARM_QUEUE_MS = 200_000;
const leaseSeconds = Number(process.env.PREWARM_LEASE_SECONDS);
const PREWARM_LEASE_SECONDS =
  Number.isFinite(leaseSeconds) && leaseSeconds > 0 ? leaseSeconds : 600;

async function requestPrewarm(accountId: string, leaseToken: string) {
  const { data, error } = await supabase.rpc("request_list_prewarm", {
    p_account_id: accountId,
    p_lease_seconds: PREWARM_LEASE_SECONDS,
    p_lease_token: leaseToken,
  });
  if (error) {
    console.error(`Failed to request prewarm for ${accountId}:`, error);
    return null;
  }
  return data;
}

async function finishPrewarm(
  accountId: string,
  leaseToken: string,
  completedGeneration: number,
) {
  const { data, error } = await supabase.rpc("finish_list_prewarm", {
    p_account_id: accountId,
    p_lease_seconds: PREWARM_LEASE_SECONDS,
    p_lease_token: leaseToken,
    p_completed_generation: completedGeneration,
  });
  if (error) {
    console.error(`Failed to finish prewarm for ${accountId}:`, error);
    return null;
  }
  return data;
}

const FIRST_ROW = 12;

function metadataWarmer(settings: PrewarmSettings | null) {
  const language =
    settings?.metadataLanguage && isLocalizedLanguage(settings.metadataLanguage)
      ? settings.metadataLanguage
      : null;
  const source = settings && lookupSourceOf(settings);
  const posters = source === "tmdb" && language ? null : source;
  if (!posters && !language) return null;
  return async (
    titles: Parameters<typeof findTranslations>[1],
    firstPage: boolean,
  ) => {
    await Promise.all([
      language && findTranslations(language, titles, { budgetMs: Infinity }),
      firstPage &&
        posters &&
        findPosters(posters, titles.slice(0, CATALOG_PAGE_SIZE), {
          budgetMs: Infinity,
          size: "stremio",
        }),
    ]);
  };
}

function catalogTypes(mode: ConfigList["displayMode"]) {
  return mode === "split" ? (["movie", "series"] as const) : [mode];
}

type WarmList = Pick<ConfigList, "catalogSettings" | "displayMode">;

async function visibleTitles(
  { displayMode, catalogSettings }: WarmList,
  metas: SourceMeta[],
  viewer: string | null,
) {
  const filtered = filterCatalog(
    displayMode === "movie" || displayMode === "series"
      ? metas.filter((meta) => meta.type === displayMode)
      : metas,
    catalogSettings ? [catalogSettings] : [],
  );
  if (!viewer || !catalogSettings?.hideWatched) return filtered;
  const { hidden } = await watchVisibility(
    viewer,
    catalogSettings.hideWatched,
    filtered,
  );
  return filtered.filter((meta) => !hidden.has(meta.id));
}

/** Only a committed synchronization can identify new titles. Never rewarm the baseline. */
export function warmNewTitles(
  list: WarmList,
  settings: PrewarmSettings,
  viewer: string | null,
) {
  const warm = metadataWarmer(settings);
  if (!warm) return undefined;
  return (added: SourceMeta[]) => {
    scheduleBackgroundTask(() =>
      withReadPriority("background", async () => {
        const visible = await visibleTitles(list, added, viewer);
        for (const type of catalogTypes(list.displayMode)) {
          const page = visible
            .filter((meta) => type === "mixed" || meta.type === type)
            .slice(0, CATALOG_PAGE_SIZE);
          if (page.length) await warm(page, true);
        }
      }),
    );
  };
}

async function runPrewarmBatch(
  accountId: string,
  lists: ConfigList[],
  allowConnection: boolean,
  settings: PrewarmSettings | null,
) {
  const startedAt = performance.now();
  const queueDeadline = Date.now() + PREWARM_QUEUE_MS;
  let prewarmed = 0;
  let free = PREWARM_SOURCES;
  let waiting: (() => void)[] = [];
  const warm = metadataWarmer(settings);
  const next = limitConcurrency(1);
  const single = lists.length === 1 && lists[0].displayMode !== "split";
  const translate =
    !!settings?.metadataLanguage &&
    isLocalizedLanguage(settings.metadataLanguage);
  const warmCatalog = async (visible: SourceMeta[]) => {
    if (!warm || !visible.length) return;
    if (single) return warm(visible, true);
    await next(() => warm(visible.slice(0, FIRST_ROW), true), 0);
    if (visible.length > FIRST_ROW) {
      await next(
        () => warm(visible.slice(FIRST_ROW, CATALOG_PAGE_SIZE), true),
        1,
      );
    }
    if (!translate) return;
    for (let i = CATALOG_PAGE_SIZE; i < visible.length; i += 200) {
      await next(() => warm(visible.slice(i, i + 200), false), 2);
    }
  };
  const prewarmList = async (list: ConfigList) => {
    const sources = Math.min(listSources(list).length, PREWARM_SOURCES);
    while (free < sources) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    free -= sources;
    let metas: Awaited<ReturnType<typeof getListCatalog>>["metas"];
    try {
      ({ metas } = await getListCatalog(list, {
        accountId,
        sort: parseSortOption(list.sortOption),
        allowConnection,
        policy: "prewarm",
        queueDeadline,
      }));
      prewarmed += 1;
    } catch (error) {
      console.error(`Failed to prewarm list ${list.id}:`, error);
      return;
    } finally {
      free += sources;
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    }
    const listSourceList = listSources(list);
    if (listSourceList.length === 1) {
      try {
        await ensureSortedPagesPrepared(list.id, listSourceList[0]);
      } catch (error) {
        console.error(
          `Failed to prepare sorted pages for list ${list.id}:`,
          error,
        );
      }
    }
    try {
      if (!warm) return;
      const tasks: Promise<void>[] = [];
      const visible = await visibleTitles(
        list,
        metas,
        allowConnection ? accountId : null,
      );
      for (const type of catalogTypes(list.displayMode)) {
        tasks.push(
          warmCatalog(
            type === "mixed"
              ? visible
              : visible.filter((meta) => meta.type === type),
          ),
        );
      }
      await Promise.all(tasks);
    } catch (error) {
      console.error(`Failed to warm metadata for list ${list.id}:`, error);
    }
  };
  await Promise.all(lists.map(prewarmList));

  console.log(
    `Prewarmed ${prewarmed}/${lists.length} lists in ${Math.round(performance.now() - startedAt)}ms`,
  );
}

async function readPrewarmSettings(accountId: string) {
  const { data, error } = await supabase
    .from("accounts")
    .select("poster_source, rpdb_api_key, metadata_language")
    .eq("id", accountId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    posterSource: isPosterSource(data.poster_source)
      ? data.poster_source
      : DEFAULT_POSTER_SOURCE,
    rpdbApiKey: data.rpdb_api_key,
    metadataLanguage: isMetadataLanguage(data.metadata_language)
      ? data.metadata_language
      : DEFAULT_METADATA_LANGUAGE,
  } satisfies PrewarmSettings;
}

/**
 * Warm the Catalogs of an Account after a save, so Stremio's first request
 * finds them cached. Saves that arrive during a prewarm are queued through a
 * lease generation counter instead of starting a second prewarm.
 */
export async function prewarmLists(
  accountId: string,
  lists: ConfigList[],
  allowConnection: boolean,
  settings: PrewarmSettings | null = null,
) {
  const leaseToken = randomUUID();
  let generation = await requestPrewarm(accountId, leaseToken);
  if (generation === null) return;

  for (;;) {
    await withReadPriority("background", () =>
      runPrewarmBatch(accountId, lists, allowConnection, settings),
    );
    const nextGeneration = await finishPrewarm(
      accountId,
      leaseToken,
      generation,
    );
    if (nextGeneration === null) return;
    generation = nextGeneration;
    [lists, settings] = await Promise.all([
      getAccountLists(accountId),
      readPrewarmSettings(accountId),
    ]);
  }
}
