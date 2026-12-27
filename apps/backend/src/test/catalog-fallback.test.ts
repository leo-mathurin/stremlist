import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import app from "../index.js";
import {
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "./helpers/account.fixture.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import {
  cinemetaWithoutTitles,
  FakeImdb,
  IMDB_GRAPHQL,
} from "./helpers/imdb.test-utils.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db, resetRpc } from "./helpers/mock-supabase.js";
import { metasBody, readJson } from "./helpers/json.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { resetR2 } from "./helpers/r2.test-utils.js";
import {
  FakeTrakt,
  TRAKT_API,
  useTraktApp,
} from "./helpers/trakt.test-utils.js";

const OWNER = "ur216216210";
const UUID_1 = "6bde5e3d-617f-4912-950a-2f9acf815b7e";
const UUID_2 = "0f4ef1b5-0a8c-4a4e-9f1e-3b2c1d0e9a87";
const twoDaysAgo = () => new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
const CACHED_MOVIE = movie("tt0111161", { name: "The Shawshank Redemption" });

let accountId = "";

function seedWatchlist(sortOption = "added_at-asc") {
  accountId = seedLegacyAccount(OWNER).id;
  seedList(accountId, {
    id: UUID_1,
    source_ref: OWNER,
    sort_option: sortOption,
  });
}

function seedTraktList(
  source_ref: string,
  connection?: Parameters<typeof seedConnection>[2],
) {
  const { id } = seedAccount();
  if (connection) seedConnection(id, "trakt", connection);
  seedList(id, { id: UUID_1, provider: "trakt", source_ref });
  return id;
}

const imdb = new FakeImdb();
const trakt = new FakeTrakt();
const server = useMswServer();
const background = useBackgroundTasks();

function privateWatchlist() {
  imdb.watchlists.set(OWNER, "private");
}

function missingWatchlist() {
  imdb.watchlists.delete(OWNER);
}

function imdbUnreachable() {
  server.use(http.post(IMDB_GRAPHQL, () => HttpResponse.error()));
}

function numberedMovies(
  count: number,
  genres: (i: number) => string[] = () => [],
) {
  return Array.from({ length: count }, (_, i) =>
    movie(`tt${String(i).padStart(7, "0")}`, {
      name: `Movie ${i}`,
      genres: genres(i),
    }),
  );
}

async function catalog(suffix = ".json", { key = OWNER, list = UUID_1 } = {}) {
  const res = await app.request(
    `/${key}/catalog/movie/wl-${list}-movie${suffix}`,
  );
  return { res, body: await readJson(res, metasBody) };
}

function ids(body: { metas: StremioMeta[] }) {
  return body.metas.map((meta) => meta.id);
}

beforeEach(() => {
  useTraktApp();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  imdb.reset();
  trakt.reset();
  server.use(imdb.handler, trakt.handler, cinemetaWithoutTitles);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("catalog route degrades gracefully on fetch failure", () => {
  it.each(["accounts", "lists", "connections", "identity"])(
    "returns a server error when PostgREST cannot read %s",
    async (lookup) => {
      const key = seedTraktList("me/watchlist", {});
      if (lookup === "identity") {
        server.use(
          http.get("https://api.trakt.tv/users/me/watchlist", () => {
            db.tableErrors.set("connections", "ECONNRESET");
            return HttpResponse.json([]);
          }),
        );
      } else {
        db.tableErrors.set(lookup, "ECONNRESET");
      }
      const { res, body } = await catalog(".json", { key });
      expect(res.status).toBe(500);
      expect(body.metas).toEqual([]);
      expect(db.getTable("connections")[0].needs_renewal_since).toBeNull();
      if (lookup !== "identity") expect(trakt.requests).toEqual([]);
    },
  );

  it("explains that an IMDb list of people has no Titles instead of failing with a 500", async () => {
    const account = seedAccount();
    seedList(account.id, { id: UUID_1, source_ref: "ls000005354" });
    server.use(
      http.post(IMDB_GRAPHQL, () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls000005354",
              visibility: { id: "PUBLIC" },
              listType: { id: "PEOPLE" },
              titleListItemSearch: null,
            },
          },
          errors: [
            {
              message: "ls000005354 is not a Titles list",
              path: ["list", "titleListItemSearch"],
              extensions: { code: "GRAPHQL_VALIDATION_FAILED" },
            },
          ],
        }),
      ),
    );

    const first = await catalog(".json", { key: account.id });
    const search = await catalog("/search=x.json", { key: account.id });

    expect(first.res.status).toBe(200);
    expect(first.body.metas).toMatchObject([
      {
        id: "stremlist:unavailable:not_titles",
        name: "⚠️ This IMDb list has no movies or series",
      },
    ]);
    expect(search.res.status).toBe(200);
    expect(search.body.metas).toEqual([]);
  });

  it("serves public IMDb titles when the connections table cannot be read", async () => {
    const account = seedAccount();
    seedList(account.id, { id: UUID_1, source_ref: OWNER });
    db.tableErrors.set("connections", "ECONNRESET");
    imdb.watchlists.set(OWNER, [CACHED_MOVIE]);
    const { res, body } = await catalog(".json", { key: account.id });
    expect(res.status).toBe(200);
    expect(ids(body)).toEqual([CACHED_MOVIE.id]);
  });

  it.each([true, false])(
    "tries a named Trakt watchlist anonymously during a Connection outage (public: %s)",
    async (isPublic) => {
      const ref = "users/friend/watchlist";
      const key = seedTraktList(ref, {});
      db.tableErrors.set("connections", "ECONNRESET");
      if (isPublic) trakt.serve(`/${ref}`, [CACHED_MOVIE]);
      else trakt.fail(`/${ref}`, 401);
      imdb.titles.set(CACHED_MOVIE.id, CACHED_MOVIE);
      const { res, body } = await catalog(".json", { key });
      expect(
        trakt.requestsOf(`/${ref}`).map((request) => request.token),
      ).toEqual([null]);
      expect(res.status).toBe(isPublic ? 200 : 500);
      expect(ids(body)).toEqual(isPublic ? [CACHED_MOVIE.id] : []);
    },
  );

  it.each(["IMDb", "R2"])(
    "serves a waiting card when %s delays a cold catalog, then records the fill",
    async (slow) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      seedWatchlist();
      imdb.watchlists.set(OWNER, [CACHED_MOVIE]);
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const previous = db.getTable("accounts")[0].last_fetched_at;
      async function stall() {
        arrived.resolve();
        await release.promise;
      }
      let blockManifest = slow === "R2";
      server.use(
        http.get(`*/watchlists/${UUID_1}/manifest.json`, async () => {
          if (blockManifest) await stall();
        }),
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          if (slow === "IMDb") {
            blockManifest = true;
            await stall();
          }
          return imdb.answer(request);
        }),
      );
      let response: Awaited<ReturnType<typeof catalog>> | undefined;
      const pending = catalog().then((result) => {
        response = result;
      });
      try {
        await arrived.promise;
        cache.delete(UUID_1);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(response?.res.status).toBe(200);
        expect(response?.body.metas[0]?.id).toBe("stremlist:queued:imdb");
        expect(cache.get(UUID_1)).toBeNull();
        expect(background.scheduled).toBeGreaterThan(0);
      } finally {
        release.resolve();
        await pending;
        await background.settle();
      }
      expect(db.getTable("accounts")[0].last_fetched_at).not.toEqual(previous);
      expect(cache.get(UUID_1)?.data.metas[0]?.id).toBe(CACHED_MOVIE.id);
      expect(ids((await catalog()).body)).toEqual([CACHED_MOVIE.id]);
      expect(imdb.requestsOf("WatchListPage")).toHaveLength(1);
    },
  );

  describe.each([
    ["a private watchlist", privateWatchlist],
    ["no watchlist", missingWatchlist],
  ])("search when IMDb returns %s", (_error, failWatchlist) => {
    it.each([
      "/search=alien.json",
      ".json?search=alien",
      "/search=.json",
      ".json?search=",
    ])("returns no informational cards for %s", async (suffix) => {
      seedWatchlist();
      failWatchlist();

      const { res, body } = await catalog(suffix);

      expect(res.status).toBe(200);
      expect(body).toEqual({ metas: [] });
    });
  });

  it("keeps a saved IMDb chart when GraphQL temporarily fails", async () => {
    accountId = seedLegacyAccount(OWNER).id;
    const sourceRef = "imdb:top-rated-movies";
    seedList(accountId, { id: UUID_1, source_ref: sourceRef });
    cache.seed(UUID_1, [CACHED_MOVIE], twoDaysAgo(), {
      provider: "imdb",
      sourceRef,
    });
    imdb.fail("ChartTitles");
    const { body } = await catalog();
    expect(imdb.requestsOf("ChartTitles")).toHaveLength(1);
    expect(ids(body)).toEqual([CACHED_MOVIE.id]);
    expect(cache.get(UUID_1)?.data.metas).toHaveLength(1);
  });

  it("hides cached search results when IMDb confirms the list is private", async () => {
    seedWatchlist();
    cache.seed(
      UUID_1,
      [CACHED_MOVIE, { ...CACHED_MOVIE, id: "tt0078748", name: "Alien" }],
      twoDaysAgo(),
    );
    privateWatchlist();

    const { res, body } = await catalog("/search=alien.json");

    expect(res.status).toBe(200);
    expect(ids(body)).toEqual([]);
    expect(cache.get(UUID_1)).toBeNull();
  });

  it("returns a 200 'private' card naming a watchlist or a list when there is no cache", async () => {
    seedWatchlist();
    seedList(accountId, { id: UUID_2, source_ref: "ls012345678", position: 1 });
    privateWatchlist();
    imdb.lists.set("ls012345678", "private");

    const watchlist = await catalog();
    const list = await catalog(".json", { list: UUID_2 });

    expect(watchlist.res.status).toBe(200);
    expect(watchlist.body.metas).toMatchObject([
      {
        id: "stremlist:unavailable:private",
        type: "movie",
        name: "⚠️ This IMDb watchlist is private",
      },
    ]);
    expect(list.body.metas[0].name).toBe("⚠️ This IMDb list is private");
  });

  it("returns a 200 'not found' card when the IMDb list does not exist", async () => {
    seedWatchlist();
    missingWatchlist();

    const { res, body } = await catalog();

    expect(res.status).toBe(200);
    expect(ids(body)).toEqual(["stremlist:unavailable:not_found"]);
  });

  it.each([
    ["private", privateWatchlist],
    ["not_found", missingWatchlist],
  ] as const)(
    "purges an expired small catalog on confirmed %s",
    async (reason, refuse) => {
      seedWatchlist();
      cache.seed(UUID_1, [CACHED_MOVIE], twoDaysAgo());
      refuse();
      expect(ids((await catalog()).body)).toEqual([
        "stremlist:unavailable:" + reason,
      ]);
      expect(cache.get(UUID_1)).toBeNull();
    },
  );

  it("still serves a NON-empty stale cache <= 24h as a graceful fallback when fetch fails, but refuses > 24h on uncertain access", async () => {
    seedWatchlist();
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
    cache.seed(UUID_1, [CACHED_MOVIE], sixHoursAgo);
    imdbUnreachable();

    const { res, body } = await catalog();
    expect(res.status).toBe(200);
    expect(ids(body)).toEqual([CACHED_MOVIE.id]);

    cache.seed(UUID_1, [CACHED_MOVIE], twoDaysAgo());
    const over24h = await catalog();
    expect(over24h.res.status).toBe(500);
    expect(ids(over24h.body)).toEqual([]);
    expect(cache.get(UUID_1)?.data.metas).toHaveLength(1);
  });

  it.each([".json", "/search=alien.json"])(
    "keeps the 500 for an unexpected/transient server error at %s",
    async (suffix) => {
      seedWatchlist();
      imdbUnreachable();

      const { res, body } = await catalog(suffix);

      expect(res.status).toBe(500);
      expect(body).toEqual({ metas: [] });
    },
  );
});

describe("catalog pagination", () => {
  it("sorts and pages across types only for a mixed catalog", async () => {
    seedWatchlist("title-asc");
    cache.seed(UUID_1, [
      movie("tt0000001", { name: "Charlie" }),
      movie("tt0000002", { type: "series", name: "Bravo" }),
      movie("tt0000003", { name: "Alpha" }),
    ]);
    const url = `/${OWNER}/catalog/mixed/wl-${UUID_1}-mixed/skip=1.json`;
    expect((await readJson(await app.request(url), metasBody)).metas).toEqual(
      [],
    );
    db.getTable("lists")[0].display_mode = "mixed";
    const page = await readJson(await app.request(url), metasBody);
    expect(page.metas).toMatchObject([
      { type: "series", name: "Bravo" },
      { type: "movie", name: "Charlie" },
    ]);
  });

  it("serves Stremio pages of at most 100 items using the skip extra", async () => {
    seedWatchlist();
    cache.seed(UUID_1, numberedMovies(205));

    const first = await catalog();
    const pages = [
      first.body,
      (await catalog("/skip=100.json")).body,
      (await catalog("/skip=200.json")).body,
    ];

    expect(pages.map((page) => page.metas.length)).toEqual([100, 100, 5]);
    expect(pages.map((page) => page.metas[0].id)).toEqual([
      "tt0000000",
      "tt0000100",
      "tt0000200",
    ]);
    expect(first.res.headers.get("Cache-Control")).toBe("no-store");
    expect(first.res.headers.get("Vercel-CDN-Cache-Control")).toBe(
      "public, s-maxage=30, stale-while-revalidate=60",
    );
  });

  it("keeps random pages stable and non-overlapping within a cache generation", async () => {
    seedWatchlist("random");
    cache.seed(UUID_1, numberedMovies(205));

    const firstIds = ids((await catalog()).body);
    const secondIds = ids((await catalog("/skip=100.json")).body);

    expect(ids((await catalog()).body)).toEqual(firstIds);
    expect(new Set([...firstIds, ...secondIds]).size).toBe(200);
  });

  it("rejects an invalid skip value", async () => {
    seedWatchlist();
    cache.seed(UUID_1, [CACHED_MOVIE]);

    const { res, body } = await catalog("/skip=wat.json");

    expect(res.status).toBe(400);
    expect(body).toEqual({ metas: [] });
  });
});

describe("catalog dropdown filters", () => {
  const titles: StremioMeta[] = [
    movie("tt0000001", {
      name: "Zulu",
      genres: ["Drama"],
      releaseInfo: "1990",
      imdbRating: "7",
      runtime: "2h 5m",
    }),
    movie("tt0000002", {
      name: "Alpha",
      genres: ["Comedy"],
      releaseInfo: "2000",
      imdbRating: "9",
      runtime: "45m",
    }),
    movie("tt0000003", {
      name: "Beta",
      genres: ["Drama", "Comedy"],
      releaseInfo: "1999",
      imdbRating: "8",
      runtime: "1h 30m",
    }),
    movie("tt0000004", { name: "Unknown", genres: ["Drama"] }),
    movie("tt0000005", {
      type: "series",
      name: "Series",
      genres: ["Comedy"],
      releaseInfo: "1995",
      runtime: "20m",
    }),
  ];

  beforeEach(() => {
    seedWatchlist("title-desc");
    cache.seed(UUID_1, titles);
  });

  async function names(suffix: string) {
    const { res, body } = await catalog(suffix);
    expect(res.status).toBe(200);
    return body.metas.map((meta) => meta.name);
  }

  it.each([
    ["Comedy", ["Beta", "Alpha"]],
    ["1990s", ["Zulu", "Beta"]],
    ["Date Added (Newest)", ["Unknown", "Beta", "Alpha", "Zulu"]],
    ["Date Added (Oldest)", ["Zulu", "Alpha", "Beta", "Unknown"]],
    ["Title (A-Z)", ["Alpha", "Beta", "Unknown", "Zulu"]],
    ["IMDb Rating (Highest)", ["Alpha", "Beta", "Zulu", "Unknown"]],
    ["Release Year (Newest)", ["Alpha", "Beta", "Zulu", "Unknown"]],
    ["Shortest", ["Alpha", "Beta", "Zulu", "Unknown"]],
    ["Longest", ["Zulu", "Beta", "Alpha", "Unknown"]],
    ["Nonexistent", []],
    ["All", ["Zulu", "Unknown", "Beta", "Alpha"]],
  ])("applies %s without changing the saved sort", async (filter, expected) => {
    expect(await names(`/genre=${encodeURIComponent(filter)}.json`)).toEqual(
      expected,
    );
    expect(db.getTable("lists")[0].sort_option).toBe("title-desc");
  });

  it("handles both path parameter orders and query parameters", async () => {
    for (const suffix of [
      "/genre=Comedy&skip=1.json",
      "/skip=1&genre=Comedy.json",
      ".json?genre=Comedy&skip=1",
    ])
      expect(await names(suffix)).toEqual(["Alpha"]);
  });

  it("filters the full catalog before taking a page", async () => {
    cache.reset();
    cache.seed(
      UUID_1,
      numberedMovies(410, (i) => [i % 2 === 0 ? "Comedy" : "Drama"]),
    );
    const pages = [
      await names("/genre=Comedy.json"),
      await names("/genre=Comedy&skip=100.json"),
      await names("/genre=Comedy&skip=200.json"),
    ];
    expect(pages.map((page) => page.length)).toEqual([100, 100, 5]);
    expect(new Set(pages.flat()).size).toBe(205);
  });

  it("keeps the dropdown shuffle stable between pages", async () => {
    const first = await names("/genre=Shuffle.json");
    expect(await names("/genre=Shuffle.json")).toEqual(first);
    expect(await names("/genre=Shuffle&skip=2.json")).toEqual(first.slice(2));
    expect(first).toHaveLength(4);
  });

  it("combines saved filters with the dropdown and search", async () => {
    db.getTable("lists")[0].catalog_settings = {
      genre: "Comedy",
      decade: 1990,
      maxRuntime: 90,
      minRating: 8,
    };
    expect(await names("/genre=IMDb%20Rating%20(Highest).json")).toEqual([
      "Beta",
    ]);
    expect(await names("/search=bet.json")).toEqual(["Beta"]);
    expect(await names("/search=alpha.json")).toEqual([]);
    expect(await names("/genre=Drama&search=BETA.json")).toEqual(["Beta"]);
  });

  it("searches literal encoded ampersands, plus signs and accented titles", async () => {
    cache.reset();
    cache.seed(UUID_1, [{ ...CACHED_MOVIE, name: "Amélie & A+B" }]);
    expect(
      await names(`/search=${encodeURIComponent("amelie & a+b")}.json`),
    ).toEqual(["Amélie & A+B"]);
    expect(await names("/search=%20%20.json")).toEqual([]);
  });

  it("only serves enabled preset catalogs and shares their source list", async () => {
    expect((await catalog("--short.json")).body.metas).toEqual([]);
    db.getTable("lists")[0].catalog_settings = {
      presets: ["short", "rated", "shuffle"],
      minRating: 8,
    };
    expect(await names("--short.json")).toEqual(["Beta", "Alpha"]);
    expect(await names("--rated.json")).toEqual(["Alpha", "Beta"]);
  });

  it("sorts and filters series by nextEpisodeRuntimeMinutes without leaking it to Stremio", async () => {
    db.getTable("lists")[0].sort_option = "runtime-asc";
    db.getTable("lists")[0].catalog_settings = { maxRuntime: 50 };
    cache.reset();
    cache.seed(UUID_1, [
      {
        ...movie("tt9000001", { name: "Long Finale", runtime: "25m" }),
        type: "series",
        nextEpisodeRuntimeMinutes: 75,
      },
      {
        ...movie("tt9000002", { name: "Typical Fallback", runtime: "42m" }),
        type: "series",
      },
      {
        ...movie("tt9000003", { name: "Short Next", runtime: "60m" }),
        type: "series",
        nextEpisodeRuntimeMinutes: 28,
      },
    ]);

    const res = await app.request(
      `/${OWNER}/catalog/series/wl-${UUID_1}-series.json`,
    );
    expect(res.status).toBe(200);
    const body = await readJson(res, metasBody);
    expect(body.metas.map((meta) => meta.name)).toEqual([
      "Short Next",
      "Typical Fallback",
    ]);
    for (const meta of body.metas) {
      expect("nextEpisodeRuntimeMinutes" in meta).toBe(false);
    }
  });
});

describe("catalog access through Account IDs and Legacy aliases", () => {
  it("does not answer through the internal ID of an Account that has a Legacy alias", async () => {
    seedWatchlist();
    cache.seed(UUID_1, [CACHED_MOVIE]);

    expect((await catalog(".json", { key: accountId })).body).toEqual({
      metas: [],
    });
  });

  it("does not serve a List of another Account", async () => {
    seedLegacyAccount(OWNER);
    seedList(seedAccount().id, { id: UUID_1, source_ref: "ur12345678" });
    cache.seed(UUID_1, [CACHED_MOVIE]);

    expect((await catalog()).body).toEqual({ metas: [] });
  });

  it("never serves a Connection list through a Legacy alias, even from cache", async () => {
    accountId = seedLegacyAccount(OWNER).id;
    seedList(accountId, {
      id: UUID_1,
      provider: "trakt",
      source_ref: "me/watchlist",
    });
    cache.seed(UUID_1, [CACHED_MOVIE]);

    const { res, body } = await catalog();

    expect(res.status).toBe(200);
    expect(body).toEqual({ metas: [] });
  });
});

describe("information cards for Lists that cannot be read", () => {
  function seedPlexList(sourceRef: string) {
    const { id } = seedAccount();
    seedConnection(id, "plex", {
      accessToken: JSON.stringify({
        clientId: "00000000-0000-4000-8000-000000000001",
        token: "test-device",
      }),
    });
    seedList(id, { id: UUID_1, provider: "plex", source_ref: sourceRef });
    return id;
  }

  it("explains an unreachable Plex server unless searching or a saved copy exists", async () => {
    const sourceRef = "servers/server/library/1";
    const key = seedPlexList(sourceRef);
    const origin = "https://8-8-8-8." + "a".repeat(32) + ".plex.direct:8443";
    server.use(
      http.get("https://plex.tv/api/v2/resources", () =>
        HttpResponse.json([
          {
            name: "Server",
            clientIdentifier: "server",
            provides: "server",
            accessToken: "server-token",
            connections: [{ uri: origin, relay: false, local: false }],
          },
        ]),
      ),
      http.get(origin + "/identity", () => HttpResponse.error()),
    );

    const { res, body } = await catalog(".json", { key });
    expect(res.status).toBe(200);
    expect(body.metas).toMatchObject([
      {
        name: "⚠️ Stremlist cannot reach this Plex Media Server",
        description:
          "Check that the server is running and Remote Access is enabled in Plex.",
      },
    ]);
    const search = await catalog("/search=alien.json", { key });
    expect(search.res.status).toBe(200);
    expect(search.body.metas).toEqual([]);

    cache.seed(UUID_1, [CACHED_MOVIE], twoDaysAgo(), {
      provider: "plex",
      sourceRef,
    });
    expect(ids((await catalog(".json", { key })).body)).toEqual([
      CACHED_MOVIE.id,
    ]);
  });

  it("explains the MDBList request limit unless searching or a saved copy exists", async () => {
    const sourceRef = "me/ratings";
    const { id: key } = seedAccount();
    seedConnection(key, "mdblist");
    seedList(key, { id: UUID_1, provider: "mdblist", source_ref: sourceRef });
    server.use(
      http.get("https://api.mdblist.com/*", () =>
        HttpResponse.json(
          { error: "Rate limit" },
          { status: 429, headers: { "Retry-After": "3600" } },
        ),
      ),
    );

    const { res, body } = await catalog(".json", { key });
    expect(res.status).toBe(200);
    expect(body.metas).toMatchObject([
      {
        id: "stremlist:unavailable:rate_limited",
        name: "⚠️ Your MDBList account reached its request limit",
        description:
          "All the apps connected to your MDBList account share this limit. Try again later.",
      },
    ]);
    const search = await catalog("/search=alien.json", { key });
    expect(search.res.status).toBe(200);
    expect(search.body.metas).toEqual([]);

    cache.seed(UUID_1, [CACHED_MOVIE], twoDaysAgo(), {
      provider: "mdblist",
      sourceRef,
    });
    expect(ids((await catalog(".json", { key })).body)).toEqual([
      CACHED_MOVIE.id,
    ]);
  });

  it("drops cached Plex titles after a denied read, keeping fallback only while access is uncertain", async () => {
    const sourceRef = "users/test/lists/abcd";
    const id = seedPlexList(sourceRef);
    cache.seed(UUID_1, [CACHED_MOVIE], twoDaysAgo(), {
      provider: "plex",
      sourceRef,
    });
    const api = "https://community.plex.tv/api";
    server.use(http.post(api, () => new HttpResponse(null, { status: 503 })));
    expect(ids((await catalog(".json", { key: id })).body)).toEqual([
      CACHED_MOVIE.id,
    ]);
    cache.unwritable.add(UUID_1);
    server.use(http.post(api, () => new HttpResponse(null, { status: 403 })));
    expect(ids((await catalog(".json", { key: id })).body)).toEqual([
      "stremlist:unavailable:private",
    ]);
    server.use(http.post(api, () => new HttpResponse(null, { status: 503 })));
    expect(ids((await catalog(".json", { key: id })).body)).not.toContain(
      CACHED_MOVIE.id,
    );
  });

  async function traktCatalog(
    sourceRef: string,
    connection?: Parameters<typeof seedConnection>[2],
  ) {
    const key = seedTraktList(sourceRef, connection);
    const { res, body } = await catalog(".json", { key });
    expect(res.status).toBe(200);
    return body;
  }

  it.each([
    {
      name: "asks to connect the Provider when a Connection list has no Connection",
      sourceRef: "me/watchlist",
      disabled: false,
      card: ["needs_connection", "⚠️ This watchlist needs your Trakt account"],
    },
    {
      name: "says the Provider is temporarily unavailable when it is turned off",
      sourceRef: "users/leo/watchlist",
      disabled: true,
      card: ["disabled", "⚠️ Trakt is temporarily unavailable"],
    },
  ])("$name", async ({ sourceRef, disabled, card: [reason, name] }) => {
    trakt.serve(`/${sourceRef.replace(/^me\//, "users/me/")}`, [CACHED_MOVIE]);
    if (disabled) vi.stubEnv("DISABLED_PROVIDERS", "trakt");

    const body = await traktCatalog(sourceRef);

    expect(body.metas).toMatchObject([
      { id: `stremlist:unavailable:${reason}`, name },
    ]);
    expect(trakt.requests).toEqual([]);
  });

  it.each([
    {
      name: "explains that a list needs a paid plan",
      sourceRef: "lists/123",
      path: "/lists/123/items",
      status: 420,
      card: ["premium_only", "⚠️ This list needs a paid Trakt plan"],
    },
    {
      name: "uses Provider-neutral copy for private lists of other Providers",
      sourceRef: "users/leo/lists/secret",
      path: "/users/leo/lists/secret/items",
      status: 401,
      card: ["private", "⚠️ This Trakt list is private"],
    },
  ])("$name", async ({ sourceRef, path, status, card: [reason, name] }) => {
    trakt.fail(path, status);

    const body = await traktCatalog(sourceRef);

    expect(body.metas).toMatchObject([
      { id: `stremlist:unavailable:${reason}`, name },
    ]);
  });

  it("reads a Connection list once the Account has a Connection", async () => {
    trakt.serve("/users/me/watchlist", [CACHED_MOVIE]);
    imdb.titles.set(CACHED_MOVIE.id, CACHED_MOVIE);

    expect(
      ids(
        await traktCatalog("me/watchlist", { accessToken: "token-of-account" }),
      ),
    ).toEqual([CACHED_MOVIE.id]);
    expect(
      trakt.requestsOf("/users/me/watchlist").map((request) => request.token),
    ).toEqual(["token-of-account"]);
  });

  it("keeps serving the last cached Catalog of a turned-off Provider", async () => {
    trakt.serve("/users/leo/watchlist", []);
    vi.stubEnv("DISABLED_PROVIDERS", "trakt");
    cache.seed(UUID_1, [CACHED_MOVIE], new Date(0));

    expect(ids(await traktCatalog("users/leo/watchlist"))).toEqual([
      CACHED_MOVIE.id,
    ]);
    expect(trakt.requests).toEqual([]);
  });

  it("asks to connect again when a Connection expired, instead of failing with a 500", async () => {
    trakt.serve("/users/me/watchlist", []);

    const body = await traktCatalog("me/watchlist", {
      refreshToken: null,
      expiresAt: new Date(Date.now() - 60_000),
    });

    expect(ids(body)).toEqual(["stremlist:unavailable:needs_connection"]);
  });
});

describe("catalog Vercel CDN cache headers", () => {
  const PUBLIC_CDN_HEADER = "public, s-maxage=30, stale-while-revalidate=60";

  it("caches public-only accounts at the Vercel CDN while keeping Cache-Control: no-store", async () => {
    const account = seedAccount();
    seedList(account.id, { id: UUID_1, source_ref: OWNER });
    cache.seed(UUID_1, [CACHED_MOVIE]);

    const { res, body } = await catalog(".json", { key: account.id });

    expect(res.status).toBe(200);
    expect(ids(body)).toEqual([CACHED_MOVIE.id]);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Vercel-CDN-Cache-Control")).toBe(PUBLIC_CDN_HEADER);
  });

  it("does not cache an expired copy at the CDN, so the next visit gets the refreshed Titles", async () => {
    const key = seedTraktList("users/leo/watchlist");
    cache.seed(UUID_1, [CACHED_MOVIE], new Date(Date.now() - 24 * 60 * 60_000));
    trakt.serve("/users/leo/watchlist", [CACHED_MOVIE]);
    const slow = Promise.withResolvers<void>();
    server.use(
      http.get(`${TRAKT_API}/users/leo/watchlist`, async ({ request }) => {
        await slow.promise;
        return trakt.answer(request);
      }),
    );

    const { res, body } = await catalog(".json", { key });
    slow.resolve();

    expect(ids(body)).toEqual([CACHED_MOVIE.id]);
    expect(res.headers.get("Vercel-CDN-Cache-Control")).toBeNull();
  });

  it("does not cache the saved copy at the CDN while the Provider fails", async () => {
    const key = seedTraktList("users/leo/watchlist");
    cache.seed(UUID_1, [CACHED_MOVIE], new Date(Date.now() - 24 * 60 * 60_000));
    trakt.fail("/users/leo/watchlist", 503);

    const { res, body } = await catalog(".json", { key });

    expect(ids(body)).toEqual([CACHED_MOVIE.id]);
    expect(res.headers.get("Vercel-CDN-Cache-Control")).toBeNull();
  });

  it("never sets Vercel-CDN-Cache-Control for connected, action, hideWatched, RPDB, new-titles, or unavailable responses", async () => {
    const connected = seedAccount();
    seedConnection(connected.id, "trakt");
    seedList(connected.id, { id: UUID_1, source_ref: OWNER });
    cache.seed(UUID_1, [CACHED_MOVIE]);

    const actions = seedAccount({ actions_enabled: true });
    seedList(actions.id, { id: UUID_2, source_ref: OWNER });
    cache.seed(UUID_2, [CACHED_MOVIE]);

    const rpdb = seedAccount({ rpdb_api_key: "secret-rpdb" });
    const rpdbListId = "11111111-1111-4111-8111-111111111111";
    seedList(rpdb.id, { id: rpdbListId, source_ref: OWNER });
    cache.seed(rpdbListId, [CACHED_MOVIE]);

    const hidden = seedAccount();
    const hiddenListId = "22222222-2222-4222-8222-222222222222";
    seedList(hidden.id, {
      id: hiddenListId,
      source_ref: OWNER,
      catalog_settings: { hideWatched: true },
    });
    cache.seed(hiddenListId, [CACHED_MOVIE]);

    const withNew = seedAccount({ new_titles_catalog: true });
    const withNewListId = "33333333-3333-4333-8333-333333333333";
    seedList(withNew.id, { id: withNewListId, source_ref: OWNER });

    const unavailableAccount = seedAccount();
    const unavailableListId = "44444444-4444-4444-8444-444444444444";
    seedList(unavailableAccount.id, {
      id: unavailableListId,
      source_ref: OWNER,
    });
    privateWatchlist();

    const responses = await Promise.all([
      app.request(`/${connected.id}/catalog/movie/wl-${UUID_1}-movie.json`),
      app.request(`/${actions.id}/catalog/movie/wl-${UUID_2}-movie.json`),
      app.request(`/${rpdb.id}/catalog/movie/wl-${rpdbListId}-movie.json`),
      app.request(`/${hidden.id}/catalog/movie/wl-${hiddenListId}-movie.json`),
      app.request(`/${withNew.id}/catalog/movie/stremlist-new-movie.json`),
      app.request(
        `/${unavailableAccount.id}/catalog/movie/wl-${unavailableListId}-movie.json`,
      ),
    ]);

    for (const res of responses) {
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Vercel-CDN-Cache-Control")).toBeNull();
    }
  });
});
