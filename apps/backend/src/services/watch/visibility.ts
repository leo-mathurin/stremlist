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
import { movieWatched, seriesVideos } from "./library";
import { readLibraryItems, readLibraryMeta } from "./pace";
import { linkOf } from "./state";

type Title = Pick<StremioMeta, "id" | "type">;
type Status = NonNullable<CatalogPreview["watched"]>["status"];
type Visibility = { status: Status; hidden: Set<string> };
function visible(status: Status = "ok") {
  return { status, hidden: new Set<string>() };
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
const decisions = new LruCache<string, boolean>({
  maxEntries: 20_000,
  ttlMs: 60_000,
});

export async function fromLibrary(
  titles: Title[],
  items: LibraryItem[],
  episodes = seriesVideos,
  now = Date.now(),
  signal?: AbortSignal,
) {
  const result = visible();
  const byId = new Map(items.map((item) => [item._id, item]));
  await mapWithConcurrency(titles, 5, async (title) => {
    signal?.throwIfAborted();
    const item = byId.get(title.id);
    if (!item || item.type !== title.type) return;
    if (item.type === "movie") {
      if (movieWatched(item)) result.hidden.add(title.id);
      return;
    }
    const field = item.state?.watched;
    if (!field) return;
    try {
      const videos = await episodes(title.id);
      const watched = watchedVideos(field, videos);
      const done = watched.size ? caughtUp(videos, watched, now) : null;
      if (done == null) result.status = "partial";
      if (done) result.hidden.add(title.id);
    } catch {
      result.status = "partial";
    }
  });
  return result;
}

async function current(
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
  if (!data) return visible("unlinked");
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
  const result = visible();
  const missing: Title[] = [];
  const cacheKey = (t: Title) => [link, t.type, t.id, meta.get(t.id)].join("/");
  for (const t of titles) {
    if (!meta.has(t.id)) continue;
    const value = decisions.get(cacheKey(t));
    if (value === undefined) missing.push(t);
    else if (value) result.hidden.add(t.id);
  }
  for (let i = 0; i < missing.length; i += 100) {
    signal.throwIfAborted();
    const batch = missing.slice(i, i + 100);
    const items = await readLibraryItems(
      auth,
      batch.map((t) => t.id),
    );
    const read = await fromLibrary(
      batch,
      items,
      seriesVideos,
      Date.now(),
      signal,
    );
    if (read.status === "partial") result.status = "partial";
    for (const t of batch) {
      const hide = read.hidden.has(t.id);
      if (read.status === "ok" || hide) decisions.set(cacheKey(t), hide);
      if (hide) result.hidden.add(t.id);
    }
  }
  return result;
}

export async function watchVisibility(
  accountId: string | null,
  enabled: boolean | undefined,
  titles: Title[],
) {
  if (!enabled || !titles.length) return visible();
  if (!accountId) return visible("unlinked");
  const known = titles.filter((t) => IMDB_TITLE_ID_PATTERN.test(t.id));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      current(accountId, known, controller.signal),
      new Promise<Visibility>((resolve) => {
        timer = setTimeout(() => resolve(visible("unavailable")), 5000);
      }),
    ]);
    if (result.status === "ok" && known.length !== titles.length)
      result.status = "partial";
    return result;
  } catch {
    return visible("unavailable");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
