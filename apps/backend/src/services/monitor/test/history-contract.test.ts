import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { resetSimklState } from "../../../providers/simkl";
import {
  calls,
  connection,
  json,
  restoreStubs,
  serveApi,
  useFreshLimiters,
} from "../../../providers/test/oauth-harness";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { r2Objects, resetR2 } from "../../../test/helpers/r2.test-utils";
import { seriesVideos } from "../../watch/library";
import { runContracts } from "../contracts";
import { checkHistory, checkStremio } from "../history-contract";

const server = useMswServer();
const FIVE = [1, 2, 3, 4, 5];
const seasons = (eps: number[]) =>
  eps.length
    ? [{ number: 1, episodes: eps.map((number) => ({ number })) }]
    : [];
const cinemeta = (id: string, count: number) => ({
  meta: {
    videos: Array.from({ length: count }, (_, i) => ({
      id: `${id}:1:${i + 1}`,
      season: 1,
      episode: i + 1,
      released: `2019-05-0${i + 1}T00:00:00.000Z`,
    })),
  },
});

function mockCinemeta(completed = 5, partial = 2) {
  server.use(
    http.get("https://v3-cinemeta.strem.io/meta/series/:file", ({ params }) => {
      const id = String(params.file).replace(/\.json$/, "");
      if (id === "tt7366338") return HttpResponse.json(cinemeta(id, completed));
      if (id === "tt0185906") return HttpResponse.json(cinemeta(id, partial));
      return new HttpResponse(null, { status: 404 });
    }),
  );
}

beforeEach(() => {
  useFreshLimiters();
  resetR2();
  resetSimklState();
  vi.stubEnv("TRAKT_CLIENT_ID", "trakt-id");
  vi.stubEnv("SIMKL_CLIENT_ID", "simkl-id");
  vi.stubEnv("MDBLIST_CLIENT_ID", "mdb-id");
  mockCinemeta();
});
afterEach(restoreStubs);

it("checks trakt without duplicating history reads and rejects bad rating", async () => {
  let rating = 8;
  serveApi(server, ["https://api.trakt.tv"], ({ url }) => {
    if (url.pathname === "/sync/watched/movies")
      return json([{ movie: { ids: { imdb: "tt0133093" } } }]);
    if (url.pathname === "/sync/watched/shows") {
      expect(url.searchParams.get("extended")).toContain("progress");
      return json([
        { show: { ids: { imdb: "tt7366338" } }, seasons: seasons(FIVE) },
        { show: { ids: { imdb: "tt0185906" } }, seasons: seasons([1]) },
      ]);
    }
    if (url.pathname === "/sync/ratings/movies")
      return json([
        { type: "movie", rating, movie: { ids: { imdb: "tt0133093" } } },
      ]);
    return json([]);
  });

  await checkHistory(connection("trakt", "acc-test", "tok-secret"));
  expect(
    calls.filter((c) => c.url.pathname.startsWith("/sync/watched/")),
  ).toHaveLength(2);
  rating = 7;
  await expect(
    checkHistory(connection("trakt", "acc-test", "tok-secret")),
  ).rejects.toThrow("Rating mismatch");
});

it("reads simkl fresh via activities without R2 writes and catches missing episodes on 200", async () => {
  let eps = FIVE;
  const key = "connections/acc-test/simkl/library.json";
  const snap = JSON.stringify({
    version: 3,
    authorization: "authorization-1",
    activities: { all: "2026-10-01T00:00:00Z" },
    checkedAt: Date.now(),
    items: [],
  });
  r2Objects.set(key, snap);
  serveApi(server, ["https://api.simkl.com"], ({ url }) => {
    if (url.pathname === "/sync/activities")
      return json({ all: "2026-10-01T00:00:00Z" });
    if (url.pathname === "/sync/all-items/movies")
      return json({
        movies: [
          {
            status: "completed",
            user_rating: 8,
            movie: { ids: { simkl: 53992, imdb: "tt0133093" } },
          },
        ],
      });
    if (url.pathname === "/sync/all-items/shows")
      return json({
        shows: [
          {
            status: "completed",
            show: { ids: { simkl: 1057374, imdb: "tt7366338" } },
            seasons: seasons(eps),
          },
          {
            status: "watching",
            show: { ids: { simkl: 3744, imdb: "tt0185906" } },
            seasons: seasons([1]),
          },
        ],
      });
    return json({ anime: [] });
  });

  await checkHistory(connection("simkl", "acc-test", "tok-secret"));
  expect(calls.map((c) => c.url.pathname)).toEqual([
    "/sync/activities",
    "/sync/all-items/shows",
    "/sync/all-items/movies",
    "/sync/all-items/anime",
  ]);
  expect(r2Objects.get(key)).toBe(snap);

  eps = [];
  await expect(
    checkHistory(connection("simkl", "acc-test", "tok-secret")),
  ).rejects.toThrow("Missing watched episode");
});

it("checks mdblist watch history and rating, rejecting missing episodes on 200", async () => {
  let withEps = true;
  const ep = (imdb: string, number: number) => ({
    episode: { season: 1, number, show: { ids: { imdb } } },
  });
  serveApi(server, ["https://api.mdblist.com"], ({ url }) => {
    expect(url.searchParams.get("apikey")).toBe("test-api-key");
    if (url.pathname === "/sync/watched")
      return json({
        movies: [{ movie: { ids: { imdb: "tt0133093" } } }],
        shows: [{ show: { ids: { imdb: "tt7366338" } } }],
        episodes: withEps
          ? [...FIVE.map((n) => ep("tt7366338", n)), ep("tt0185906", 1)]
          : [],
      });
    if (url.pathname === "/sync/ratings")
      return json({
        movies: [{ rating: 8, movie: { ids: { imdb: "tt0133093" } } }],
      });
    return json({ movies: [], shows: [] });
  });

  await checkHistory("test-api-key");
  withEps = false;
  await expect(checkHistory("test-api-key")).rejects.toThrow("Missing watched");
});

it("checks Stremio visibility with fresh Cinemeta", async () => {
  const items = [
    { _id: "tt0133093", type: "movie", state: { timesWatched: 1 } },
    {
      _id: "tt7366338",
      type: "series",
      state: { watched: "tt7366338:1:5:17:eJxj+MAIAAHkAPI=" },
    },
    {
      _id: "tt0185906",
      type: "series",
      state: { watched: "tt0185906:1:1:6:eJxTYAAAAEIAIQ==" },
    },
  ];
  const meta = items.map((i) => [i._id, 1]);
  server.use(
    http.post("https://api.strem.io/api/datastoreMeta", () =>
      HttpResponse.json({ result: meta }),
    ),
    http.post("https://api.strem.io/api/datastoreGet", () =>
      HttpResponse.json({ result: items }),
    ),
  );
  await checkStremio("test-key");
  expect(await seriesVideos("tt7366338", true)).toHaveLength(5);
  mockCinemeta(0, 2);
  await expect(checkStremio("test-key")).rejects.toThrow(
    "Missing watched episode",
  );
  expect(await seriesVideos("tt7366338")).toHaveLength(5);
  mockCinemeta();
  items.pop();
  await expect(checkStremio("test-key")).rejects.toThrow(
    "Missing watched episode",
  );
  meta.pop();
  await expect(checkStremio("test-key")).rejects.toThrow(
    "Missing Stremio library metadata",
  );
});

it("preserves only the reset marker after a Stremio retry", async () => {
  vi.stubEnv("DISABLED_PROVIDERS", "trakt");
  vi.stubEnv("CONTRACT_STREMIO_AUTH_KEY", "test-key");
  server.use(
    http.post(
      "https://api.strem.io/api/datastoreMeta",
      () =>
        new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("ECONNRESET sensitive"));
            },
          }),
        ),
    ),
  );
  const results = await runContracts(["trakt"]);
  expect(
    results.find((r) => r.type === "stremio:history-contract"),
  ).toMatchObject({
    provider: "trakt",
    status: "failed",
    error: "ECONNRESET",
  });
});
