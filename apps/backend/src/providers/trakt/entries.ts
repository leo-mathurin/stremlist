import { asImdbId } from "@stremlist/shared/constants";
import { z } from "zod";
import type { SourceEntry } from "../types";

const traktIdsSchema = z.object({
  trakt: z.number().nullish(),
  slug: z.string().nullish(),
  imdb: z.string().nullish(),
  tmdb: z.number().nullish(),
});

export const traktMediaSchema = z.object({
  title: z.string().nullish(),
  year: z.number().nullish(),
  ids: traktIdsSchema.nullish(),
  /** When the show's latest episode aired (shows in Up Next). */
  last_aired: z.string().nullish(),
});
export type TraktMedia = z.infer<typeof traktMediaSchema>;

/**
 * One item of a Trakt response that carries a movie or a show: list and
 * watchlist items (`type` + object), chart rows (`watchers` + object), sync
 * rows (`last_watched_at` + object), ratings (`rated_at` + object), up next
 * rows (`show` + `progress`), playback rows (`paused_at` + movie, or episode
 * + its show), calendar rows (`first_aired` or `released` + object).
 */
export const traktItemSchema = z.object({
  type: z.string().optional(),
  movie: traktMediaSchema.nullish(),
  show: traktMediaSchema.nullish(),
  listed_at: z.string().nullish(),
  last_watched_at: z.string().nullish(),
  collected_at: z.string().nullish(),
  last_collected_at: z.string().nullish(),
  rated_at: z.string().nullish(),
  paused_at: z.string().nullish(),
  first_aired: z.string().nullish(),
  released: z.string().nullish(),
  /**
   * Up next rows give the show's progress. Playback rows give a percentage,
   * which Stremlist does not use.
   */
  progress: z
    .union([
      z.object({
        last_watched_at: z.string().nullish(),
        next_episode: z.object({ runtime: z.number().nullish() }).nullish(),
      }),
      z.number().transform(() => null),
    ])
    .nullish(),
});
export type TraktItem = z.infer<typeof traktItemSchema>;

export function imdbIdOf(media: TraktMedia | null | undefined) {
  return asImdbId(media?.ids?.imdb) ?? null;
}

/** A Trakt movie or show as a Source list entry. */
export function mediaToEntry(media: TraktMedia, type: "movie" | "series") {
  const ids = media.ids ?? {};
  const entry: SourceEntry = { type };
  const imdbId = imdbIdOf(media);
  if (imdbId) entry.imdbId = imdbId;
  const externalIds: NonNullable<SourceEntry["externalIds"]> = {};
  if (typeof ids.tmdb === "number") externalIds.tmdb = { id: ids.tmdb, type };
  if (typeof ids.trakt === "number") externalIds.trakt = ids.trakt;
  if (Object.keys(externalIds).length > 0) entry.externalIds = externalIds;
  if (media.title) entry.title = media.title;
  if (typeof media.year === "number") entry.year = media.year;
  return entry;
}

/**
 * The Title behind a list item. Seasons and episodes in a list stand for
 * their show; people and anything unknown are skipped.
 */
export function itemToEntry(item: TraktItem) {
  if (item.movie && (item.type === undefined || item.type === "movie")) {
    return mediaToEntry(item.movie, "movie");
  }
  if (item.show) return mediaToEntry(item.show, "series");
  return null;
}

/** The entry with the date it joined the Source list, when Trakt gives one. */
export function withAddedAt(
  entry: SourceEntry,
  date: string | null | undefined,
) {
  return date ? { ...entry, addedAt: date } : entry;
}

/** Same Title twice (several seasons of one show in a list) keeps the first. */
export function uniqueEntries(entries: SourceEntry[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const id =
      entry.imdbId ??
      (entry.externalIds?.trakt !== undefined
        ? `trakt:${entry.externalIds.trakt}`
        : null);
    if (!id) return true;
    const key = `${entry.type}:${id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Sort by a date ascending (oldest first, the canonical order). The sort is
 * stable, so items with the same or no date keep the Provider's order.
 */
export function oldestFirst<T>(
  items: T[],
  dateOf: (item: T) => string | null | undefined,
) {
  const time = (item: T) => {
    const value = dateOf(item);
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  return items
    .map((item, index) => ({ item, index, at: time(item) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1))
    .map(({ item }) => item);
}

/** m1, s1, m2, s2…: keeps each chart's rank while mixing both kinds. */
export function interleave<T>(first: T[], second: T[]) {
  const result: T[] = [];
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (i < first.length) result.push(first[i]);
    if (i < second.length) result.push(second[i]);
  }
  return result;
}
