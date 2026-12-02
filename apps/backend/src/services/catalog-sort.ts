import type { SortOptions } from "@stremlist/shared/constants";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { shuffleArray } from "../utils";

export type CatalogSort = SortOptions & {
  /** Breaks ties of `by`. */
  tieBreak?: SortOptions;
};

export interface EpisodeRuntime {
  nextEpisodeRuntimeMinutes?: number;
}

function runtimeMinutes(runtime?: string) {
  const match = runtime?.match(/^(?:(\d+)h\s*)?(?:(\d+)m(?:in)?)?$/);
  if (!match || (!match[1] && !match[2])) return null;
  const minutes = Number(match[1] || 0) * 60 + Number(match[2] || 0);
  return minutes > 0 ? minutes : null;
}

export function titleRuntimeMinutes(meta: StremioMeta & EpisodeRuntime) {
  return meta.nextEpisodeRuntimeMinutes ?? runtimeMinutes(meta.runtime);
}

function releaseTime(meta: StremioMeta & { latestEpisodeAt?: string }) {
  return Date.parse(meta.latestEpisodeAt ?? meta.released ?? "");
}

export function sortCatalog<
  T extends StremioMeta & { latestEpisodeAt?: string } & EpisodeRuntime,
>(metas: T[], sort: CatalogSort, generation: string) {
  const indices = metas.map((_, index) => index);
  const ranks: number[] = [];
  if (sort.by === "random" || sort.tieBreak?.by === "random") {
    shuffleArray([...indices], generation).forEach((index, rank) => {
      ranks[index] = rank;
    });
  }
  function compare(a: number, b: number, { by, order }: CatalogSort) {
    const direction = order === "desc" ? -1 : 1;
    if (by === "random") return ranks[a] - ranks[b];
    if (by === "added_at") return (a - b) * direction;
    if (by === "title")
      return metas[a].name.localeCompare(metas[b].name) * direction;
    const value = (meta: T) => {
      switch (by) {
        case "year":
          return Number.parseInt(meta.releaseInfo ?? "", 10) || 0;
        case "rating":
          return Number.parseFloat(meta.imdbRating ?? "") || 0;
        case "runtime":
          return titleRuntimeMinutes(meta) ?? NaN;
        case "released":
          return releaseTime(meta);
      }
    };
    const left = value(metas[a]);
    const right = value(metas[b]);
    if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0;
    if (!Number.isFinite(right)) return -1;
    return (left - right) * direction;
  }
  return indices
    .sort(
      (a, b) =>
        compare(a, b, sort) ||
        (sort.tieBreak ? compare(a, b, sort.tieBreak) : 0),
    )
    .map((index) => metas[index]);
}
