import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import { countCatalogFilters } from "@stremlist/shared/catalog-settings";
import type { DisplayMode, TitleType } from "@stremlist/shared/constants";
import { parseSortOption } from "@stremlist/shared/constants";
import type { MergeableList } from "@stremlist/shared/list-merge";
import { listSources } from "@stremlist/shared/list-merge";
import type { ListCatalog } from "@stremlist/shared/manifest-catalogs";
import { listCatalogs } from "@stremlist/shared/manifest-catalogs";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { scheduleBackgroundTask } from "../lib/background";
import type {
  EntriesEnd,
  ProviderAdapter,
  SourceEntry,
} from "../providers/types";
import { enrichTitles } from "../titles/enrich";
import { resolveEntries, STRATEGY_CHUNK } from "../titles/resolver";

const SPARE_ENTRIES = 2;
const RESOLVE_BUDGET_MS = 3_000;

export type FirstTitlesRow = ListCatalog & { titles: StremioMeta[] };

type SavedMetas = Promise<NonNullable<Parameters<typeof enrichTitles>[1]>>;

interface FirstTitlesList extends MergeableList {
  sortOption: string;
  displayMode?: DisplayMode;
  catalogSettings?: CatalogSettings;
}

/** Whether the first Titles of the List depend on nothing but its order. */
export function canShowFirstTitles(list: FirstTitlesList) {
  return (
    listSources(list).length === 1 &&
    parseSortOption(list.sortOption).by === "added_at" &&
    !list.catalogSettings?.hideWatched &&
    countCatalogFilters(list.catalogSettings ?? {}) === 0
  );
}

/**
 * Finds the first Titles of a List while its Source list is still being
 * read. `offer` takes the entries at one end of the list, in list order, and
 * acts only once, on the end that the List shows first. A failure is silent:
 * the whole preview follows. Wait for `resolved` before the IDs of the whole
 * list are looked up, so that none is looked up twice.
 */
export function firstTitlesFinder(
  list: FirstTitlesList,
  titlesPerCatalog: number,
  emit: (rows: FirstTitlesRow[]) => void,
) {
  const newestFirst = parseSortOption(list.sortOption).order === "desc";
  const end: EntriesEnd = newestFirst ? "newest" : "oldest";
  const catalogs = listCatalogs(list).filter(({ preset }) => !preset);
  const shows = (type: TitleType) =>
    catalogs.some(
      (catalog) => catalog.type === "mixed" || catalog.type === type,
    );
  let resolving: Promise<unknown> | undefined;

  function firstEntries(entries: SourceEntry[]) {
    const counts = new Map<string, number>();
    return (newestFirst ? entries.toReversed() : entries).filter((entry) => {
      const type = entry.meta?.type ?? entry.type;
      if (type && !shows(type)) return false;
      const key = type ?? "unknown";
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count <= titlesPerCatalog + SPARE_ENTRIES;
    });
  }

  async function show(
    entries: SourceEntry[],
    resolution: ReturnType<typeof resolveEntries>,
    savedMetas?: SavedMetas,
  ) {
    const { resolved } = await resolution;
    const wanted = new Set(entries);
    const enriched = await enrichTitles(
      resolved
        .filter(({ entry }) => !entry.meta && wanted.has(entry))
        .map(({ imdbId, entry }) => ({ imdbId, type: entry.type })),
      await savedMetas,
    );
    const imdbIds = new Map(
      resolved.map(({ entry, imdbId }) => [entry, imdbId]),
    );
    const metas = new Map<string, StremioMeta>();
    for (const entry of entries) {
      const meta = entry.meta ?? enriched.get(imdbIds.get(entry) ?? "");
      if (meta && !metas.has(meta.id)) metas.set(meta.id, meta);
    }
    return catalogs.map((catalog) => {
      const titles = [...metas.values()]
        .filter(({ type }) => catalog.type === "mixed" || catalog.type === type)
        .slice(0, titlesPerCatalog);
      return { ...catalog, titles };
    });
  }

  return {
    end,
    offer(
      adapter: ProviderAdapter,
      entries: SourceEntry[],
      offered: EntriesEnd | "all",
      savedMetas?: SavedMetas,
    ) {
      if (resolving || (offered !== "all" && offered !== end)) return;
      const first = firstEntries(entries);
      if (first.length === 0) return;
      const chosen = new Set(first);
      const others = (newestFirst ? entries.toReversed() : entries)
        .filter((entry) => !chosen.has(entry))
        .slice(0, Math.max(0, STRATEGY_CHUNK - first.length));
      const resolution = resolveEntries(adapter, [...first, ...others], {
        budgetMs: RESOLVE_BUDGET_MS,
        needed: first.length,
      });
      resolving = resolution.catch(() => undefined);
      const shown = show(first, resolution, savedMetas).then(
        (rows) => {
          if (rows.some(({ titles }) => titles.length > 0)) emit(rows);
        },
        (error: unknown) => {
          console.warn(
            "Finding the first titles of a preview failed:",
            error instanceof Error ? error.message : error,
          );
        },
      );
      scheduleBackgroundTask(() => shown);
    },
    resolved: () => resolving ?? Promise.resolve(),
  };
}

export type FirstTitlesFinder = ReturnType<typeof firstTitlesFinder>;
