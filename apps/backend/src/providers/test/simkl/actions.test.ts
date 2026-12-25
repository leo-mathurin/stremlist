import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { RateLimiter } from "../../http";
import { simklLimiters } from "../../simkl/api";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { simklProvider } from "../../simkl";
import {
  apiCalls,
  calls,
  clearCalls,
  connection,
  ctx,
  json,
  resetSimklTest,
  restoreStubs,
  routes,
  storedLibrary,
} from "./harness";
import { oneSecondLater } from "../../../test/helpers/clock.test-utils";

const server = useMswServer();

beforeEach(() => resetSimklTest(server));
afterEach(restoreStubs);

describe("simkl actions", () => {
  const actions = simklProvider.actions;
  if (!actions) throw new Error("Simkl must support Actions");

  function lastPost() {
    const post = calls.filter((call) => call.method === "POST").at(-1);
    if (!post) throw new Error("no POST");
    return {
      path: post.url.pathname,
      body: JSON.parse(post.body ?? "null") as unknown,
      headers: post.headers,
    };
  }

  function acceptWrites() {
    for (const path of [
      "/sync/add-to-list",
      "/sync/history",
      "/sync/history/remove",
      "/sync/ratings",
      "/sync/ratings/remove",
    ]) {
      routes.set(`POST ${path}`, () =>
        json({ added: {}, not_found: { movies: [], shows: [] } }, 201),
      );
    }
  }

  it("derives membership from the same library", async () => {
    const membership = await actions.getMembership(connection);
    expect(new Set(membership.watchlist)).toEqual(
      new Set(["tt0000999", "tt0158552", "tt0110912"]),
    );
    expect(new Set(membership.watched)).toEqual(
      new Set(["tt0944947", "tt1520211", "tt0068646", "tt2560140"]),
    );
    expect(new Set(membership.watchedEpisodes)).toEqual(
      new Set([
        "tt0944947:1:1",
        "tt0944947:1:2",
        "tt1520211:1:2",
        "tt2560140:2:1",
      ]),
    );
    expect(membership.ratings).toEqual({ tt0944947: 9, tt0068646: 10 });
  });

  it("adds to plan to watch", async () => {
    acceptWrites();
    await actions.perform(
      connection,
      { kind: "watchlist", add: true },
      { imdbId: "tt1375666", type: "movie" },
    );
    const post = lastPost();
    expect(post.path).toBe("/sync/add-to-list");
    expect(post.headers.get("Content-Type")).toBe("application/json");
    expect(post.headers.get("Authorization")).toBe("Bearer simkl_at_test");
    expect(post.body).toEqual({
      movies: [{ ids: { imdb: "tt1375666" }, to: "plantowatch" }],
    });
  });

  it("automatic watchlist additions preserve a completed title", async () => {
    acceptWrites();
    await actions.perform(
      connection,
      { kind: "watchlist", add: true, preserveExistingStatus: true },
      { imdbId: "tt0068646", type: "movie" },
    );
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("preserves a completed movie stored in Simkl's anime bucket", async () => {
    acceptWrites();
    routes.set("GET /sync/all-items/anime", () => ({
      anime: [
        {
          status: "completed",
          anime_type: "movie",
          show: { ids: { simkl: 1234, imdb: "tt1375666" } },
        },
      ],
    }));
    await actions.perform(
      connection,
      { kind: "watchlist", add: true, preserveExistingStatus: true },
      { imdbId: "tt1375666", type: "movie" },
    );
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("a delayed automatic addition cannot replace a watched write", async () => {
    acceptWrites();
    await actions.perform(
      connection,
      { kind: "watched", add: true },
      { imdbId: "tt1375666", type: "movie" },
    );
    routes.set("GET /sync/activities", () => json({ all: null }));
    routes.set("GET /sync/all-items/movies", () =>
      json({
        movies: [
          {
            status: "completed",
            movie: { ids: { simkl: 1234, imdb: "tt1375666" } },
          },
        ],
      }),
    );
    clearCalls();
    await actions.perform(
      connection,
      { kind: "watchlist", add: true, preserveExistingStatus: true },
      { imdbId: "tt1375666", type: "movie" },
    );
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    expect(apiCalls()).toContain("GET /sync/all-items/movies");
  });

  it("automatic additions refuse to write when the current status cannot be read", async () => {
    acceptWrites();
    routes.set("GET /sync/all-items/movies", () =>
      json({ error: "down" }, 503),
    );
    await expect(
      actions.perform(
        connection,
        { kind: "watchlist", add: true, preserveExistingStatus: true },
        { imdbId: "tt1375666", type: "movie" },
      ),
    ).rejects.toThrow();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("does not send after the action deadline expires", async () => {
    acceptWrites();
    await expect(
      actions.perform(
        connection,
        { kind: "watched", add: true },
        { imdbId: "tt1375666", type: "movie" },
        AbortSignal.abort(),
      ),
    ).rejects.toThrow();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("checks provider status independently of an older in-flight library read", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let status = "plantowatch";
    let reads = 0;
    routes.set("GET /sync/all-items/movies", async () => {
      const captured = status;
      reads++;
      if (reads === 1) {
        started.resolve();
        await release.promise;
      }
      return {
        movies: [
          {
            status: captured,
            movie: { ids: { simkl: 1234, imdb: "tt1375666" } },
          },
        ],
      };
    });
    routes.set("POST /sync/history", () => {
      status = "completed";
      return json({ added: {}, not_found: {} });
    });
    routes.set("POST /sync/add-to-list", () => {
      status = "plantowatch";
      return json({ added: {}, not_found: {} });
    });
    const background = actions.getMembership(connection);
    await started.promise;
    await actions.perform(
      connection,
      { kind: "watched", add: true },
      { imdbId: "tt1375666", type: "movie" },
    );
    const add = () =>
      actions.perform(
        connection,
        { kind: "watchlist", add: true, preserveExistingStatus: true },
        { imdbId: "tt1375666", type: "movie" },
      );
    const addition = add();
    try {
      await vi.waitFor(() => expect(reads).toBe(2));
      await addition;
    } finally {
      release.resolve();
      await Promise.all([background, addition]);
    }
    expect(status).toBe("completed");
    await add();
    expect(status).toBe("completed");
    expect(
      apiCalls().filter((call) => call === "POST /sync/add-to-list"),
    ).toEqual([]);
  });

  it("starts the HTTP timeout only once it has a POST slot", async () => {
    acceptWrites();
    const limits = simklLimiters(await connection.getAccessToken());
    const previous = limits.post;
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    let startedBeforeSlot = -1;
    limits.post = new (class extends RateLimiter {
      override async acquire() {
        await super.acquire();
        startedBeforeSlot = timeouts.mock.calls.length;
      }
    })(1, 1000);
    try {
      await actions.perform(
        connection,
        { kind: "watched", add: true },
        { imdbId: "tt1375666", type: "movie" },
        AbortSignal.timeout(60_000),
      );
      expect(lastPost().path).toBe("/sync/history");
      expect(timeouts.mock.calls.slice(startedBeforeSlot)).toEqual([[15_000]]);
    } finally {
      limits.post = previous;
      timeouts.mockRestore();
    }
  });

  it("removes a planned title, but never a watched one", async () => {
    acceptWrites();
    await actions.getMembership(connection);

    await actions.perform(
      connection,
      { kind: "watchlist", add: false },
      { imdbId: "tt0158552", type: "series" },
    );
    expect(lastPost()).toMatchObject({
      path: "/sync/history/remove",
      body: { shows: [{ ids: { imdb: "tt0158552" } }] },
    });

    clearCalls();
    await actions.perform(
      connection,
      { kind: "watchlist", add: false },
      { imdbId: "tt0068646", type: "movie" },
    );
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("checks the current library before it removes a title", async () => {
    acceptWrites();
    await actions.getMembership(connection);
    clearCalls();

    await actions.perform(
      connection,
      { kind: "watchlist", add: false },
      { imdbId: "tt0158552", type: "series" },
    );
    expect(apiCalls()).toEqual([
      "GET /sync/all-items/shows",
      "GET /sync/all-items/movies",
      "GET /sync/all-items/anime",
      "POST /sync/history/remove",
    ]);
  });

  it("refuses to remove a title when the library cannot be read", async () => {
    acceptWrites();
    routes.set("GET /sync/all-items/movies", () =>
      json({ error: "down" }, 503),
    );

    await expect(
      actions.perform(
        connection,
        { kind: "watchlist", add: false },
        { imdbId: "tt0158552", type: "series" },
      ),
    ).rejects.toThrow();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("marks episodes, shows and movies as watched", async () => {
    acceptWrites();
    await actions.perform(
      connection,
      { kind: "watched", add: true },
      {
        imdbId: "tt2560140",
        type: "series",
        episode: { season: 2, episode: 4 },
      },
    );
    expect(lastPost()).toEqual(
      expect.objectContaining({
        path: "/sync/history",
        body: {
          shows: [
            {
              ids: { imdb: "tt2560140" },
              use_tvdb_anime_seasons: true,
              seasons: [{ number: 2, episodes: [{ number: 4 }] }],
            },
          ],
        },
      }),
    );

    oneSecondLater();
    await actions.perform(
      connection,
      { kind: "watched", add: true },
      { imdbId: "tt0944947", type: "series" },
    );
    expect(lastPost().body).toEqual({
      shows: [{ ids: { imdb: "tt0944947" }, status: "completed" }],
    });

    oneSecondLater();
    await actions.perform(
      connection,
      { kind: "watched", add: false },
      { imdbId: "tt0068646", type: "movie" },
    );
    expect(lastPost()).toMatchObject({
      path: "/sync/history/remove",
      body: { movies: [{ ids: { imdb: "tt0068646" } }] },
    });
  });

  it("dates a watched movie or episode with the time Stremio gives", async () => {
    acceptWrites();
    const at = "2026-11-12T10:00:00.000Z";
    await actions.perform(
      connection,
      { kind: "watched", add: true, watchedAt: at },
      { imdbId: "tt0068646", type: "movie" },
    );
    expect(lastPost().body).toEqual({
      movies: [{ ids: { imdb: "tt0068646" }, watched_at: at }],
    });
    oneSecondLater();
    await actions.perform(
      connection,
      { kind: "watched", add: true, watchedAt: at },
      {
        imdbId: "tt2560140",
        type: "series",
        episode: { season: 2, episode: 4 },
      },
    );
    expect(lastPost().body).toEqual({
      shows: [
        {
          ids: { imdb: "tt2560140" },
          use_tvdb_anime_seasons: true,
          seasons: [{ number: 2, episodes: [{ number: 4, watched_at: at }] }],
        },
      ],
    });
  });

  it("unmarks a show season by season and keeps it in the library", async () => {
    acceptWrites();
    await actions.getMembership(connection);
    await actions.perform(
      connection,
      { kind: "watched", add: false },
      { imdbId: "tt0944947", type: "series" },
    );
    expect(lastPost()).toMatchObject({
      path: "/sync/history/remove",
      body: {
        shows: [
          {
            ids: { imdb: "tt0944947" },
            use_tvdb_anime_seasons: true,
            seasons: [{ number: 1 }],
          },
        ],
      },
    });
  });

  it("rates and removes ratings", async () => {
    acceptWrites();
    await actions.perform(
      connection,
      { kind: "rating", rating: 8 },
      { imdbId: "tt0944947", type: "series" },
    );
    expect(lastPost()).toMatchObject({
      path: "/sync/ratings",
      body: { shows: [{ ids: { imdb: "tt0944947" }, rating: 8 }] },
    });
    oneSecondLater();
    await actions.perform(
      connection,
      { kind: "rating", rating: null },
      { imdbId: "tt0068646", type: "movie" },
    );
    expect(lastPost()).toMatchObject({
      path: "/sync/ratings/remove",
      body: { movies: [{ ids: { imdb: "tt0068646" } }] },
    });
  });

  it("fails when Simkl does not know the title", async () => {
    routes.set("POST /sync/history", () =>
      json(
        {
          added: { movies: 0 },
          not_found: { movies: [{ ids: { imdb: "tt9999999" } }], shows: [] },
        },
        201,
      ),
    );
    await expect(
      actions.perform(
        connection,
        { kind: "watched", add: true },
        { imdbId: "tt9999999", type: "movie" },
      ),
    ).rejects.toThrow(/tt9999999/);
  });

  it("checks activities again on the next read after an Action", async () => {
    acceptWrites();
    await simklProvider.fetchSource("me/plantowatch", ctx());
    await actions.perform(
      connection,
      { kind: "watchlist", add: true },
      { imdbId: "tt1375666", type: "movie" },
    );
    expect(storedLibrary().checkedAt).toBe(0);
    clearCalls();
    await simklProvider.fetchSource("me/plantowatch", ctx());
    expect(apiCalls()).toEqual(["GET /sync/activities"]);
  });

  it("marks every Connection list stale, since a title has one status", () => {
    const all = [
      "me/watching",
      "me/plantowatch",
      "me/hold",
      "me/completed",
      "me/dropped",
      "me/history",
      "me/ratings",
      "me/airing-soon",
      "me/continue-watching",
    ];
    expect(actions.kinds).toEqual(["watchlist", "watched", "rating"]);
    expect(actions.affectedSources({ kind: "watchlist", add: true })).toEqual(
      all,
    );
    expect(actions.affectedSources({ kind: "watched", add: false })).toEqual(
      all,
    );
    expect(actions.affectedSources({ kind: "rating", rating: 5 })).toEqual(all);
  });
});
