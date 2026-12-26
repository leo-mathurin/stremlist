import type { WatchSource } from "@stremlist/shared/catalog-settings";
import { getConnectionAccess } from "../connections";
import { getProvider, isProviderEnabled } from "../../providers/registry";
import type { Membership } from "../../providers/types";
import type { CatalogPreview } from "@stremlist/shared/catalog-preview";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import { mapWithConcurrency } from "../../lib/concurrency";
import { decryptSecret } from "../../lib/crypto";
import { LruCache } from "../../lib/lru";
import { supabase } from "../../lib/supabase";
import type { LibraryItem } from "../stremio";
import type { SeriesVideo } from "./bitfield";
import { watchedVideos } from "./bitfield";
import {
  CATALOG_SERIES_READS,
  catalogSeriesVideos,
  movieWatched,
} from "./library";
import { readLibraryItems, readLibraryMeta } from "./pace";
import { linkOf } from "./state";

type Title = Pick<StremioMeta, "id" | "type">;
type Status = NonNullable<CatalogPreview["watched"]>["status"];
type Visibility = {
  status: Status;
  hidden: Set<string>;
  missingSources?: WatchSource[];
};
function visible(status: Status = "ok") {
  const result: Visibility = { status, hidden: new Set() };
  return result;
}

export function caughtUp(
  videos: SeriesVideo[],
  watched: Set<string>,
  now: number,
) {
  const regular = videos.filter((v) => v.season > 0 && v.episode > 0);
  const dated = regular.map((v) => ({
    id: v.id,
    time: Date.parse(v.released ?? ""),
  }));
  if (dated.some((v) => !Number.isFinite(v.time))) return null;
  const aired = dated.filter((v) => v.time <= now);
  if (!aired.length) return null;
  return aired.every((v) => watched.has(v.id));
}

const snapshots = new LruCache<string, Promise<Map<string, number>>>({
  maxEntries: 30,
  ttlMs: 60_000,
});
const libraryItems = new LruCache<string, LibraryItem>({
  maxEntries: 20_000,
  ttlMs: 60_000,
});

export async function fromLibrary(
  titles: Title[],
  items: LibraryItem[],
  episodes = catalogSeriesVideos,
  now = Date.now(),
  signal?: AbortSignal,
  history?: { watched: Set<string>; episodes: Set<string> },
) {
  const result = visible();
  const byId = new Map(items.map((item) => [item._id, item]));
  const shows: Title[] = [];
  for (const title of titles) {
    if (title.type === "series") {
      shows.push(title);
      continue;
    }
    const item = byId.get(title.id);
    if (
      history?.watched.has(title.id) ||
      (item?.type === "movie" && movieWatched(item))
    )
      result.hidden.add(title.id);
  }
  const deadline =
    signal &&
    new Promise<SeriesVideo[]>((resolve) => {
      signal.addEventListener("abort", () => resolve([]), { once: true });
    });
  await mapWithConcurrency(shows, CATALOG_SERIES_READS, async (title) => {
    const item = byId.get(title.id);
    const marked = history?.watched.has(title.id);
    const field = item?.type === "series" ? item.state?.watched : undefined;
    if (!field && !marked) return;
    try {
      signal?.throwIfAborted();
      const read = episodes(title.id);
      const videos = await (deadline ? Promise.race([read, deadline]) : read);
      const watched = watchedVideos(field, videos);
      if (marked) {
        for (const video of videos) {
          if (
            history?.episodes.has(
              `${title.id}:${video.season}:${video.episode}`,
            )
          )
            watched.add(video.id);
        }
      }
      const done = watched.size ? caughtUp(videos, watched, now) : null;
      if (done == null) result.status = "partial";
      if (done) result.hidden.add(title.id);
    } catch {
      result.status = "partial";
    }
  });
  return result;
}

async function stremioItems(
  accountId: string,
  titles: Title[],
  signal: AbortSignal,
) {
  const { data, error } = await supabase
    .from("stremio_connections")
    .select("auth_key")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  signal.throwIfAborted();
  const link = linkOf(data.auth_key);
  const auth = decryptSecret(data.auth_key);
  let snapshot = snapshots.get(link);
  if (!snapshot) {
    snapshot = readLibraryMeta(auth)
      .then((entries) => new Map(entries))
      .catch((error: unknown) => {
        snapshots.delete(link);
        throw error;
      });
    snapshots.set(link, snapshot);
  }
  const meta = await snapshot;
  const items: LibraryItem[] = [];
  const missing: string[] = [];
  const key = (id: string) => [link, id, meta.get(id)].join("/");
  for (const { id } of titles) {
    if (!meta.has(id)) continue;
    const item = libraryItems.get(key(id));
    if (item) items.push(item);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 100) {
    signal.throwIfAborted();
    const batch = await readLibraryItems(auth, missing.slice(i, i + 100));
    for (const item of batch) {
      libraryItems.set(key(item._id), item);
      items.push(item);
    }
  }
  return items;
}

type History = Pick<Membership, "watched" | "watchedEpisodes">;
const histories = new LruCache<string, Promise<History>>({
  maxEntries: 30,
  ttlMs: 60_000,
});

async function providerHistory(
  accountId: string,
  provider: Exclude<WatchSource, "stremio">,
) {
  const actions = getProvider(provider).actions;
  if (!actions?.getWatchHistory || !isProviderEnabled(provider)) return null;
  const connection = await getConnectionAccess(accountId, provider, {
    throwOnReadError: true,
  });
  if (!connection) return null;
  const key = JSON.stringify([accountId, provider, connection.authorization]);
  const cached = histories.get(key);
  if (cached) return cached;
  const pending = actions
    .getWatchHistory(connection)
    .catch((error: unknown) => {
      histories.delete(key);
      throw error;
    });
  histories.set(key, pending);
  return pending;
}

async function current(
  accountId: string,
  sources: WatchSource[],
  titles: Title[],
  signal: AbortSignal,
) {
  const history = { watched: new Set<string>(), episodes: new Set<string>() };
  const items: LibraryItem[] = [];
  const missingSources: WatchSource[] = [];
  let failed = false;
  await Promise.all(
    sources.map(async (source) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const read =
          source === "stremio"
            ? stremioItems(accountId, titles, signal)
            : providerHistory(accountId, source);
        const data = await Promise.race([
          read,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("History timed out")),
              4000,
            );
          }),
        ]);
        if (!data) missingSources.push(source);
        else if (Array.isArray(data)) items.push(...data);
        else {
          for (const id of data.watched) history.watched.add(id);
          for (const id of data.watchedEpisodes) history.episodes.add(id);
        }
      } catch {
        failed = true;
        missingSources.push(source);
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const result = await fromLibrary(
    titles,
    items,
    catalogSeriesVideos,
    Date.now(),
    signal,
    history,
  );
  if (missingSources.length) {
    result.status =
      missingSources.length === sources.length
        ? failed
          ? "unavailable"
          : "unlinked"
        : "partial";
    if (sources.length !== 1 || sources[0] !== "stremio")
      result.missingSources = missingSources;
  }
  return result;
}

export async function watchVisibility(
  accountId: string | null,
  enabled: boolean | WatchSource[] | undefined,
  titles: Title[],
) {
  if (!enabled || !titles.length) return visible();
  if (!accountId) return visible("unlinked");
  const known = titles.filter((t) => IMDB_TITLE_ID_PATTERN.test(t.id));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const result = await current(
      accountId,
      enabled === true ? ["stremio"] : enabled,
      known,
      controller.signal,
    );
    if (result.status === "ok" && known.length !== titles.length)
      result.status = "partial";
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
