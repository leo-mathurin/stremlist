import { deflateSync } from "node:zlib";
import { isRecord, isString } from "./json.js";

export interface FakeStremio {
  authKey: string;
  /** Stremio's own Trakt integration is connected. */
  trakt: boolean;
  unavailable?: boolean;
  library: Record<string, unknown>[];
  addons: Record<string, unknown>[];
}

export function isFakeStremio(value: unknown): value is FakeStremio {
  return (
    isRecord(value) &&
    isString(value.authKey) &&
    typeof value.trakt === "boolean" &&
    (value.unavailable === undefined ||
      typeof value.unavailable === "boolean") &&
    Array.isArray(value.library) &&
    value.library.every(isRecord) &&
    Array.isArray(value.addons) &&
    value.addons.every(isRecord)
  );
}

export const SHOW = "tt0903747";
export const LAST_WATCHED = "2026-11-12T20:40:00.000Z";

function watchedField(episodes: number[]) {
  const bits = episodes.reduce((sum, episode) => sum | (1 << (episode - 1)), 0);
  const last = Math.max(...episodes);
  const encoded = deflateSync(Buffer.from([bits])).toString("base64");
  return `${SHOW}:1:${last}:${last}:${encoded}`;
}

export function movie(id: string, timesWatched: number, mtime: string) {
  return {
    _id: id,
    type: "movie",
    _mtime: mtime,
    state: {
      timesWatched,
      timeWatched: 0,
      duration: 0,
      video_id: id,
      ...(timesWatched > 0 && { lastWatched: LAST_WATCHED }),
    },
  };
}

export function series(episodes: number[], mtime: string) {
  return {
    _id: SHOW,
    type: "series",
    _mtime: mtime,
    state: {
      watched: watchedField(episodes),
      lastWatched: LAST_WATCHED,
      timesWatched: 1,
    },
  };
}
