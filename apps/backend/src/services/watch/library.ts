import { z } from "zod";
import { limitConcurrency } from "../../lib/concurrency";
import { LruCache } from "../../lib/lru";
import { providerFetch, RateLimiter } from "../../providers/http";
import type { LibraryItem } from "../stremio";
import type { SeriesVideo } from "./bitfield";
import { stremioOrder, watchedVideos } from "./bitfield";

const CINEMETA = "https://v3-cinemeta.strem.io";
const cinemetaLimiter = new RateLimiter(20, 1000);
const catalogLimiter = new RateLimiter(100, 1000);
/** How many shows the catalogs of an instance read at once, all together. */
export const CATALOG_SERIES_READS = 20;
const CATALOG_READ_TIMEOUT_MS = 5000;
const catalogSlot = limitConcurrency(CATALOG_SERIES_READS);
const videoLists = new LruCache<string, SeriesVideo[]>({
  maxEntries: 2000,
  ttlMs: 6 * 3600_000,
});

const cinemetaMetaSchema = z.object({
  meta: z
    .object({
      videos: z
        .array(
          z.object({
            id: z.unknown().optional(),
            season: z.unknown().optional(),
            episode: z.unknown().optional(),
            released: z.unknown().optional(),
            tvdb_id: z.unknown().optional(),
          }),
        )
        .optional(),
    })
    .nullish(),
});

export async function seriesVideos(
  imdbId: string,
  fresh: boolean | "no-store" = false,
  request: { limiter: RateLimiter; timeoutMs?: number } = {
    limiter: cinemetaLimiter,
  },
) {
  const cached = fresh ? undefined : videoLists.get(imdbId);
  if (cached) return cached;
  const response = await providerFetch(
    `${CINEMETA}/meta/series/${encodeURIComponent(imdbId)}.json`,
    request,
  );
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`Cinemeta answered ${response.status}`);
  const body = cinemetaMetaSchema.parse(await response.json());
  const videos = stremioOrder(
    (body.meta?.videos ?? []).flatMap(
      ({ id, season, episode, released, tvdb_id: tvdb }) =>
        typeof id === "string" &&
        typeof season === "number" &&
        typeof episode === "number" &&
        Number.isInteger(season) &&
        Number.isInteger(episode)
          ? [
              {
                id,
                season,
                episode,
                released: typeof released === "string" ? released : undefined,
                tvdb:
                  typeof tvdb === "number" && Number.isInteger(tvdb) && tvdb > 0
                    ? tvdb
                    : undefined,
              },
            ]
          : [],
    ),
  );
  if (fresh !== "no-store") videoLists.set(imdbId, videos);
  return videos;
}

/**
 * The episodes of a series for a catalog that someone waits for. Cinemeta
 * serves them from its CDN, so these reads have a faster limit of their own
 * and never wait behind Watch tracking. All open catalogs share the slots,
 * and a stuck read frees its slot when a catalog stops waiting.
 */
export async function catalogSeriesVideos(imdbId: string) {
  return (
    videoLists.get(imdbId) ??
    catalogSlot(() =>
      seriesVideos(imdbId, false, {
        limiter: catalogLimiter,
        timeoutMs: CATALOG_READ_TIMEOUT_MS,
      }),
    )
  );
}

/**
 * The TVDB ID that Cinemeta gives for each of these episodes, by
 * "season:episode". A list cached before one of them came out is read again.
 */
export async function episodeTvdbIds(
  imdbId: string,
  episodes: { season: number; episode: number }[],
) {
  const listed = (videos: SeriesVideo[]) =>
    episodes.every((e) =>
      videos.some((v) => v.season === e.season && v.episode === e.episode),
    );
  const cached = await seriesVideos(imdbId);
  const videos = listed(cached)
    ? cached
    : [...cached, ...(await seriesVideos(imdbId, true).catch(() => []))];
  const ids = new Map<string, number>();
  for (const v of videos) {
    if (v.tvdb !== undefined) ids.set(`${v.season}:${v.episode}`, v.tvdb);
  }
  return ids;
}

const titleNames = new LruCache<string, string>({
  maxEntries: 2000,
  ttlMs: 24 * 3600_000,
});
const cinemetaNameSchema = z.object({
  meta: z.object({ name: z.string().min(1) }),
});

/** The name of a title on Cinemeta, or undefined when it cannot be read. */
export async function titleName(imdbId: string, type: "movie" | "series") {
  const key = `${type}:${imdbId}`;
  const cached = titleNames.get(key);
  if (cached) return cached;
  try {
    const response = await providerFetch(
      `${CINEMETA}/meta/${type}/${encodeURIComponent(imdbId)}.json`,
      { limiter: cinemetaLimiter, timeoutMs: 3000, retryOn429: false },
    );
    if (!response.ok) return undefined;
    const body = cinemetaNameSchema.safeParse(await response.json());
    if (!body.success) return undefined;
    titleNames.set(key, body.data.meta.name);
    return body.data.meta.name;
  } catch {
    return undefined;
  }
}

/** Cinemeta has no episode list for the series: nothing can be compared. */
export const UNLISTED = "unlisted";

/**
 * The episodes that a `watched` field marks, as "season:episode". A field
 * whose anchor episode is not in the cached list reads Cinemeta again: a
 * list cached before a new episode came out cannot place it. Null when
 * Cinemeta still cannot place it; UNLISTED when Cinemeta has no list.
 */
export async function watchedEpisodes(
  imdbId: string,
  field: string | undefined,
) {
  if (!field) return new Set<string>();
  const decode = (videos: SeriesVideo[]) => {
    const ids = watchedVideos(field, videos);
    return {
      anchored:
        ids.size > 0 || videos.some((v) => field.startsWith(`${v.id}:`)),
      keys: new Set(
        videos
          .filter((v) => ids.has(v.id))
          .map((v) => `${v.season}:${v.episode}`),
      ),
    };
  };
  const videos = await seriesVideos(imdbId);
  if (videos.length === 0) return UNLISTED;
  let result = decode(videos);
  if (!result.anchored) result = decode(await seriesVideos(imdbId, true));
  return result.anchored ? result.keys : null;
}

export function mtimeOf(item: LibraryItem) {
  const value = item._mtime;
  if (typeof value === "number") return value;
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? 0 : time;
}

/** A movie counts as watched once Stremio counted one watch. */
export function movieWatched(item: LibraryItem | undefined) {
  return (item?.state?.timesWatched ?? 0) > 0;
}

/** A watched title to send to the Destinations. */
export interface WatchedTitle {
  imdbId: string;
  type: "movie" | "series";
  episode?: { season: number; episode: number };
  /** Stremio's `lastWatched`, or the time of the change. */
  watchedAt: string;
}

function watchedAt(item: LibraryItem) {
  const last = item.state?.lastWatched;
  if (last && !Number.isNaN(Date.parse(last))) return last;
  return new Date(mtimeOf(item) || Date.now()).toISOString();
}

/** The movie, when it turned watched since `before`. */
export function newMovie(item: LibraryItem, watchedBefore: boolean) {
  return !watchedBefore && movieWatched(item)
    ? [
        {
          imdbId: item._id,
          type: "movie",
          watchedAt: watchedAt(item),
        } satisfies WatchedTitle,
      ]
    : [];
}

/** The titles of these episodes ("season:episode") of a series item. */
export function episodeTitles(item: LibraryItem, episodes: Iterable<string>) {
  const at = watchedAt(item);
  return [...episodes].map((key) => {
    const [season, episode] = key.split(":").map(Number);
    return {
      imdbId: item._id,
      type: "series" as const,
      episode: { season, episode },
      watchedAt: at,
    };
  });
}

/** Whether Stremio shows this episode (`tt…:season:episode`) as watched. */
export async function isEpisodeWatched(
  item: LibraryItem | undefined,
  videoId: string,
) {
  if (!item?.state?.watched) return false;
  const [, season, episode] = videoId.split(":");
  const watched = await watchedEpisodes(item._id, item.state.watched);
  return watched instanceof Set && watched.has(`${season}:${episode}`);
}
