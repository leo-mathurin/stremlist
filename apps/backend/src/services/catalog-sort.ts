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
  if (sort.by === "added_at" && !sort.tieBreak) {
    return sort.order === "desc" ? [...metas].reverse() : [...metas];
  }
  const indices = metas.map((_, index) => index);
  const ranks: number[] = [];
  if (sort.by === "random" || sort.tieBreak?.by === "random") {
    shuffleArray([...indices], generation).forEach((index, rank) => {
      ranks[index] = rank;
    });
  }
  const numericKey = (by: SortOptions["by"]) => {
    switch (by) {
      case "year":
        return metas.map(
          (meta) => Number.parseInt(meta.releaseInfo ?? "", 10) || 0,
        );
      case "rating":
        return metas.map(
          (meta) => Number.parseFloat(meta.imdbRating ?? "") || 0,
        );
      case "runtime":
        return metas.map((meta) => titleRuntimeMinutes(meta) ?? NaN);
      case "released":
        return metas.map((meta) => releaseTime(meta));
      case "added_at":
      case "random":
      case "title":
        return null;
    }
  };
  const primaryValues = numericKey(sort.by);
  const tieValues = sort.tieBreak ? numericKey(sort.tieBreak.by) : null;
  function compare(
    a: number,
    b: number,
    { by, order }: CatalogSort,
    values: number[] | null,
  ) {
    const direction = order === "desc" ? -1 : 1;
    if (by === "random") return ranks[a] - ranks[b];
    if (by === "added_at") return (a - b) * direction;
    if (by === "title")
      return metas[a].name.localeCompare(metas[b].name) * direction;
    const left = values ? values[a] : NaN;
    const right = values ? values[b] : NaN;
    if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0;
    if (!Number.isFinite(right)) return -1;
    return (left - right) * direction;
  }
  return indices
    .sort(
      (a, b) =>
        compare(a, b, sort, primaryValues) ||
        (sort.tieBreak ? compare(a, b, sort.tieBreak, tieValues) : 0),
    )
    .map((index) => metas[index]);
}
