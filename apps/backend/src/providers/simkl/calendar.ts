import { z } from "zod";
import { titleType, toEntry } from "./entries";
import type { LibraryItem, SimklKind } from "./library";
import { parseIds, rawIdsSchema } from "./library";
import type { SharedRead } from "./trending";
import { CDN_URL, readCdnFile, sharedRead } from "./trending";

const CALENDAR_FILES: Record<SimklKind, string> = {
  shows: "tv.json",
  anime: "anime.json",
  movies: "movie_release.json",
};

const HOME_ZONES: Record<SimklKind, string> = {
  shows: "America/New_York",
  anime: "Asia/Tokyo",
  movies: "America/New_York",
};

const calendarSchema = z.object({
  calendar: z.array(
    z.object({
      simkl_id: z.number(),
      date: z.string().nullish(),
      has_time: z.boolean().nullish(),
    }),
  ),
  metadata: z.record(
    z.string(),
    z.object({ ids: rawIdsSchema.nullish() }).loose(),
  ),
});

interface Airing {
  time: number;
  dayOnly: boolean;
}

interface Airings {
  times: Map<number, Airing[]>;
  ids: Map<number, { imdb?: string; tmdb?: number }>;
}

function parseCalendar(data: unknown) {
  const { calendar, metadata } = calendarSchema.parse(data);
  const times = new Map<number, Airing[]>();
  for (const { simkl_id: simkl, date, has_time } of calendar) {
    const time = Date.parse(date ?? "");
    if (Number.isNaN(time)) continue;
    const list = times.get(simkl) ?? [];
    list.push({ time, dayOnly: has_time === false });
    times.set(simkl, list);
  }
  const ids = new Map<number, { imdb?: string; tmdb?: number }>();
  for (const simkl of times.keys()) {
    times.get(simkl)?.sort((a, b) => a.time - b.time);
    const { imdb, tmdb } = parseIds(metadata[String(simkl)]?.ids ?? {});
    if (imdb || tmdb) ids.set(simkl, { imdb, tmdb });
  }
  return { times, ids };
}

const reads = new Map<string, SharedRead<Airings>>();
function readCalendar(kind: SimklKind) {
  return readCdnFile(`${CDN_URL}/calendar/v2/${CALENDAR_FILES[kind]}`).then(
    parseCalendar,
  );
}

/** Test hook: forget the shared reads. */
export function clearCalendarReads() {
  reads.clear();
}

function wantsAirings(item: LibraryItem) {
  return titleType(item.kind, item.animeType) === "movie"
    ? item.status === "plantowatch"
    : item.status === "watching";
}

function homeDay(kind: SimklKind, time: number) {
  return new Date(time).toLocaleDateString("sv-SE", {
    timeZone: HOME_ZONES[kind],
  });
}

function isUpcoming({ time, dayOnly }: Airing, kind: SimklKind, now: number) {
  return dayOnly ? homeDay(kind, time) >= homeDay(kind, now) : time >= now;
}

/**
 * "Airing soon": the titles of the library that air in the next weeks, the
 * soonest first. A series shows when its next episode airs; a movie when it
 * comes out. The library gives the IDs; the calendar adds IDs that the
 * library does not have.
 */
export async function airingSoonEntries(
  items: LibraryItem[],
  forceRefresh = false,
  minFetchedAt?: number,
) {
  const wanted = items.filter(wantsAirings);
  const kinds = [...new Set(wanted.map((item) => item.kind))];
  const calendars = new Map(
    await Promise.all(
      kinds.map(
        async (kind) =>
          [
            kind,
            await sharedRead(reads, kind, () => readCalendar(kind), {
              forceRefresh,
              minFetchedAt,
            }),
          ] as const,
      ),
    ),
  );
  const now = Date.now();
  const airing: { item: LibraryItem; time: number }[] = [];
  for (const item of wanted) {
    const calendar = calendars.get(item.kind);
    const next = calendar?.times
      .get(item.simkl)
      ?.find((at) => isUpcoming(at, item.kind, now));
    if (!next) continue;
    const ids = calendar?.ids.get(item.simkl);
    airing.push({
      item: {
        ...item,
        imdb: item.imdb ?? ids?.imdb,
        tmdb: item.tmdb ?? ids?.tmdb,
      },
      time: next.time,
    });
  }
  return airing
    .sort((a, b) => a.time - b.time || a.item.simkl - b.item.simkl)
    .map(({ item }) => toEntry(item));
}
