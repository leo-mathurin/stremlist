import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { simklProvider } from "../../simkl";
import {
  calls,
  clearCalls,
  ctx,
  resetSimklTest,
  restoreStubs,
  routes,
} from "./harness";

const server = useMswServer();

const HOUR = 60 * 60_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

function calendar(
  airings: [number, number][],
  metadata: Record<number, Record<string, unknown>> = {},
) {
  return {
    calendar: airings.map(([simkl, hours]) => ({
      simkl_id: simkl,
      date: at(hours),
      finale_type: null,
    })),
    metadata: Object.fromEntries(
      Object.entries(metadata).map(([simkl, ids]) => [
        simkl,
        { title: `Title ${simkl}`, ids: { simkl_id: Number(simkl), ...ids } },
      ]),
    ),
  };
}

beforeEach(() => {
  resetSimklTest(server);
  routes.set("GET /calendar/v2/tv.json", () =>
    calendar([
      [2090, -48],
      [297, 10],
      [2090, 50],
    ]),
  );
  routes.set("GET /calendar/v2/anime.json", () =>
    calendar(
      [
        [439744, -6],
        [2544548, 30],
        [439744, 100],
      ],
      { 2544548: { imdb: "tt32820897", tmdb: "1333100" } },
    ),
  );
  routes.set("GET /calendar/v2/movie_release.json", () =>
    calendar([[999, 5]], { 999: { imdb: null, tmdb: "4242" } }),
  );
});
afterEach(restoreStubs);

const SERIES = 2090;
const MOVIE = 999;
const ANIME_SERIES = 439744;
const ANIME_MOVIE = 2544548;

type Airing = [simkl: number, date: string, hasTime?: boolean];

function serveAirings(file: string, airings: Airing[]) {
  routes.set(`GET /calendar/v2/${file}.json`, () => ({
    calendar: airings.map(([simkl_id, date, has_time]) => ({
      simkl_id,
      date,
      has_time,
    })),
    metadata: {},
  }));
}

async function airingAt(now: string) {
  vi.setSystemTime(new Date(now));
  // WARNING: rate limiters kept from a later clock wait for days, so load the adapter again.
  vi.resetModules();
  const { simklProvider } = await import("../../simkl");
  const { entries } = await simklProvider.fetchSource("me/airing-soon", ctx());
  return entries.map((entry) => entry.externalIds?.simkl);
}

describe("simkl airing soon", () => {
  it("lists the series in Watching and the movies in Plan to watch that air soon, the soonest first", async () => {
    const { entries, complete } = await simklProvider.fetchSource(
      "me/airing-soon",
      ctx(),
    );
    expect(complete).toBe(true);
    expect(entries.map((entry) => [entry.title, entry.type])).toEqual([
      ["Old Movie", "movie"],
      ["Attack on Titan: The Last Attack", "movie"],
      ["The Walking Dead", "series"],
      ["Shingeki no Kyojin Season 2", "series"],
    ]);
    expect(entries[1].imdbId).toBe("tt32820897");
    expect(entries[0]).toMatchObject({
      imdbId: "tt0000999",
      externalIds: { simkl: 999, tmdb: { id: 4242, type: "movie" } },
    });
    expect(entries.every((entry) => entry.sourceUrl)).toBe(true);
    expect(entries.some((entry) => entry.addedAt)).toBe(false);
  });

  it("reads the calendar files with no token, once while the CDN keeps them", async () => {
    await simklProvider.fetchSource("me/airing-soon", ctx());
    const files = calls.filter((call) => call.url.host === "data.simkl.in");
    expect(files.map((call) => call.url.pathname).sort()).toEqual([
      "/calendar/v2/anime.json",
      "/calendar/v2/movie_release.json",
      "/calendar/v2/tv.json",
    ]);
    expect(files.every((call) => !call.headers.get("Authorization"))).toBe(
      true,
    );

    clearCalls();
    await simklProvider.fetchSource("me/airing-soon", ctx());
    expect(calls).toEqual([]);
  });

  it("needs a Connection", async () => {
    await expect(
      simklProvider.fetchSource("me/airing-soon", { connection: null }),
    ).rejects.toMatchObject({ reason: "needs_connection" });
    await expect(
      simklProvider.validateSource("me/airing-soon", ctx()),
    ).resolves.toEqual({
      ok: true,
      ref: "me/airing-soon",
      suggestedTitle: "Airing Soon",
      defaultDisplayMode: "split",
    });
  });
});

describe("simkl airing soon, when only the day is known", () => {
  beforeEach(() => {
    for (const file of ["tv", "anime", "movie_release"]) serveAirings(file, []);
  });

  it.each([
    {
      title: "a movie",
      file: "movie_release",
      simkl: MOVIE,
      midnight: "2026-12-24T05:00:00Z",
      lastMinute: "2026-12-25T04:59:00Z",
      nextMidnight: "2026-12-25T05:00:00Z",
    },
    {
      title: "a series",
      file: "tv",
      simkl: SERIES,
      midnight: "2026-12-24T05:00:00Z",
      lastMinute: "2026-12-25T04:59:00Z",
      nextMidnight: "2026-12-25T05:00:00Z",
    },
    {
      title: "an anime series",
      file: "anime",
      simkl: ANIME_SERIES,
      midnight: "2026-12-23T15:00:00Z",
      lastMinute: "2026-12-24T14:59:00Z",
      nextMidnight: "2026-12-24T15:00:00Z",
    },
    {
      title: "an anime movie",
      file: "anime",
      simkl: ANIME_MOVIE,
      midnight: "2026-12-23T15:00:00Z",
      lastMinute: "2026-12-24T14:59:00Z",
      nextMidnight: "2026-12-24T15:00:00Z",
    },
    {
      title: "a series on the 23 hour day in New York",
      file: "tv",
      simkl: SERIES,
      midnight: "2027-03-14T05:00:00Z",
      lastMinute: "2027-03-15T03:59:00Z",
      nextMidnight: "2027-03-15T04:00:00Z",
    },
    {
      title: "a series on the 25 hour day in New York",
      file: "tv",
      simkl: SERIES,
      midnight: "2026-11-01T04:00:00Z",
      lastMinute: "2026-11-02T04:59:00Z",
      nextMidnight: "2026-11-02T05:00:00Z",
    },
  ])(
    "keeps $title until its day ends",
    async ({ file, simkl, midnight, lastMinute, nextMidnight }) => {
      serveAirings(file, [[simkl, midnight, false]]);
      expect(await airingAt(lastMinute)).toEqual([simkl]);
      expect(await airingAt(nextMidnight)).toEqual([]);
    },
  );

  it.each([true, undefined])(
    "drops a real midnight airing once it starts (has_time: %s)",
    async (hasTime) => {
      serveAirings("tv", [[SERIES, "2026-12-24T05:00:00Z", hasTime]]);
      expect(await airingAt("2026-12-24T04:59:00Z")).toEqual([SERIES]);
      expect(await airingAt("2026-12-24T05:01:00Z")).toEqual([]);
    },
  );

  it("orders a series by its episode of the day, then by its next episode", async () => {
    serveAirings("tv", [
      [SERIES, "2026-12-24T05:00:00Z", false],
      [SERIES, "2026-12-31T05:00:00Z", false],
    ]);
    serveAirings("anime", [[ANIME_SERIES, "2026-12-24T20:00:00Z", true]]);
    serveAirings("movie_release", [[MOVIE, "2026-12-25T05:00:00Z", false]]);
    expect(await airingAt("2026-12-24T18:00:00Z")).toEqual([
      SERIES,
      ANIME_SERIES,
      MOVIE,
    ]);
    expect(await airingAt("2026-12-25T05:00:00Z")).toEqual([MOVIE, SERIES]);
  });
});
