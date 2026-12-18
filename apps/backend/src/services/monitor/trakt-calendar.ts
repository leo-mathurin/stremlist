import { z } from "zod";
import { traktGetParsed } from "../../providers/trakt/api";
import { traktItemSchema } from "../../providers/trakt/entries";
import { CALENDAR_DAYS, parseTraktRef } from "../../providers/trakt/sources";
import type { SourceEntry } from "../../providers/types";

const DAY = 86_400_000;

/** A quiet calendar is valid when two shorter reads give the same set of titles. */
export async function calendarMismatch(
  ref: string,
  entries: SourceEntry[],
  today: string,
) {
  const source = parseTraktRef(ref);
  if (source?.kind !== "calendar") throw new Error("Invalid Trakt calendar");
  if (!entries.length) return "Empty Trakt calendar";
  const shows = source.calendar.startsWith("shows/");
  const ids = new Set<number>();
  const half = CALENDAR_DAYS / 2;
  for (const offset of [0, half]) {
    const start = Date.parse(today) + offset * DAY;
    const date = new Date(start).toISOString().slice(0, 10);
    const rows = await traktGetParsed(
      `/calendars/all/${source.calendar}/${date}/${half}`,
      z.array(traktItemSchema),
      null,
    );
    if (!rows) return "Missing Trakt calendar response";
    for (const row of rows) {
      const id = (shows ? row.show : row.movie)?.ids?.trakt;
      const released = Date.parse(
        (shows ? row.first_aired : row.released) ?? "",
      );
      // WARNING: Trakt's local release dates can overlap by a day at the UTC boundary.
      if (
        !id ||
        !Number.isFinite(released) ||
        released < start - DAY ||
        released >= start + (half + 1) * DAY
      )
        return "Invalid Trakt calendar entry";
      ids.add(id);
    }
  }
  for (const entry of entries) {
    const id = entry.externalIds?.trakt;
    if (entry.type !== (shows ? "series" : "movie") || !id || !ids.delete(id))
      return "Trakt calendar titles differ between date ranges";
  }
  return ids.size
    ? `Trakt calendar missing ${ids.size} titles found in shorter reads`
    : null;
}
