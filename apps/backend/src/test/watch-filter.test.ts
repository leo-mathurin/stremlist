import {
  listTypes,
  listTypeOf,
  PROVIDER_IDS,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import { sourceTitleType } from "@stremlist/shared/list-merge";
import {
  accountId,
  seedHistory,
  seedImdbList,
  newTitles,
  ids,
} from "./helpers/new-titles";
import { deflateSync } from "node:zlib";
import { http, HttpResponse } from "msw";
import { beforeEach, afterEach, vi, expect, it } from "vite-plus/test";
import app from "../index";
import { invalidateAccountContext } from "../services/account-context";
import { catalogSettingsSchema } from "../services/catalog-settings";
import { encryptSecret } from "../lib/crypto";
import {
  fromLibrary,
  caughtUp,
  watchVisibility,
} from "../services/watch/visibility";
import {
  LIST_IDS,
  movie,
  seedLegacyAccount,
  seedAccount,
  seedConnection,
  seedList,
  useTestEncryptionKey,
} from "./helpers/account.fixture";
import { db, resetRpc } from "./helpers/mock-supabase";
import { resetR2 } from "./helpers/r2.test-utils";
import { cache } from "./helpers/list-cache.test-utils";
import { metasBody, readJson } from "./helpers/json";
import { FakeImdb, cinemetaWithoutTitles } from "./helpers/imdb.test-utils";
import { useMswServer } from "./helpers/msw.test-utils";
import { useBackgroundTasks } from "./helpers/background.test-utils";

const server = useMswServer();
useBackgroundTasks();
const film = movie("tt0111161");
const show = movie("tt0903747", { type: "series" });
const episodes = [1, 2, 3].map((episode) => ({
  id: show.id + ":1:" + episode,
  season: 1,
  episode,
  released: "2022-01-0" + episode,
}));
const day = (n: number) => Date.parse("2022-01-0" + n);
const bits =
  show.id + ":1:2:2:" + deflateSync(Buffer.from([3])).toString("base64");

beforeEach(() => {
  useTestEncryptionKey();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
});

it("keeps a partly watched movie, an unwatched movie and a show with a new episode", async () => {
  const titles = [film, show];
  const items = [
    { _id: film.id, type: "movie", state: { timesWatched: 1 } },
    { _id: show.id, type: "series", state: { watched: bits } },
  ];
  const initial = await fromLibrary(
    titles,
    items,
    async () => episodes,
    day(2),
  );
  expect(initial.hidden).toEqual(new Set([film.id, show.id]));
  const later = await fromLibrary(
    titles,
    [
      {
        _id: film.id,
        type: "movie",
        state: { timesWatched: 0, timeWatched: 1200 },
      },
      items[1],
    ],
    async () => episodes,
    day(3),
  );
  expect(later.hidden.size).toBe(0);
});

it("ignores specials and keeps shows visible if an air date or the episode list is missing", async () => {
  const seen = new Set(episodes.map((e) => e.id));
  expect(
    caughtUp(
      [...episodes, { id: "special", season: 0, episode: 1 }],
      seen,
      day(3),
    ),
  ).toBe(true);
  expect(caughtUp([], seen, day(3))).toBeNull();
  expect(
    caughtUp(
      [...episodes, { id: "unscheduled", season: 2, episode: 1 }],
      seen,
      day(3),
    ),
  ).toBeNull();
  const result = await fromLibrary(
    [show],
    [{ _id: show.id, type: "series", state: { watched: "invalid" } }],
    async () => episodes,
  );
  expect(result.status).toBe("partial");
  expect(result.hidden.size).toBe(0);
});

it("fills the first film page from a cold list even when the first 100 movies are watched", async () => {
  const { id } = seedAccount();
  const owner = "ur221920409";
  seedList(id, {
    id: LIST_IDS[0],
    source_ref: owner,
    display_mode: "movie",
    sort_option: "added_at-asc",
    catalog_settings: { hideWatched: true },
  });
  db.insert("stremio_connections", {
    account_id: id,
    auth_key: encryptSecret("local-fixture"),
  });
  const films = Array.from({ length: 450 }, (_, i) =>
    movie(`tt${3100000 + i}`),
  );
  const seen = films.slice(0, 100);
  const imdb = new FakeImdb();
  imdb.watchlists.set(owner, films);
  server.use(
    imdb.handler,
    http.post("https://api.strem.io/api/datastoreMeta", () =>
      HttpResponse.json({ result: seen.map((item) => [item.id, 1]) }),
    ),
    http.post("https://api.strem.io/api/datastoreGet", () =>
      HttpResponse.json({
        result: seen.map((item) => ({
          _id: item.id,
          type: "movie",
          state: { timesWatched: 1 },
        })),
      }),
    ),
  );
  const response = await app.request(
    `/${id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
  );
  expect(
    (await readJson(response, metasBody)).metas.map((item) => item.id),
  ).toEqual(films.slice(100, 200).map((item) => item.id));
});

it("filters private results before pagination and search without exposing activity to the legacy alias", async () => {
  const owner = "ur216216210";
  const { id } = seedLegacyAccount(owner);
  seedList(id, {
    id: LIST_IDS[0],
    source_ref: owner,
    display_mode: "mixed",
    catalog_settings: {
      hideWatched: true,
      presets: ["short", "rated", "shuffle"],
    },
  });
  db.insert("stremio_connections", {
    account_id: id,
    auth_key: encryptSecret("local-fixture"),
  });
  const data = [
    { ...film, runtime: "70m" },
    ...Array.from({ length: 101 }, (_, index) =>
      movie("tt" + String(2000000 + index), {
        runtime: index === 0 ? "70m" : "150m",
      }),
    ),
  ];
  cache.seed(LIST_IDS[0], data);
  let reads = 0;
  server.use(
    http.post("https://api.strem.io/api/datastoreMeta", () =>
      HttpResponse.json({ result: [[film.id, 1]] }),
    ),
    http.post("https://api.strem.io/api/datastoreGet", () => {
      reads++;
      return HttpResponse.json({
        result: [{ _id: film.id, type: "movie", state: { timesWatched: 1 } }],
      });
    }),
  );
  async function catalog(key: string, extra = "") {
    const response = await app.request(
      "/" +
        key +
        "/catalog/mixed/wl-" +
        LIST_IDS[0] +
        "-mixed" +
        extra +
        ".json",
    );
    expect(response.status).toBe(200);
    return (await readJson(response, metasBody)).metas.map((t) => t.id);
  }
  expect(await catalog(owner)).toContain(film.id);
  expect(reads).toBe(0);
  db.getTable("accounts")[0].legacy_imdb_user_id = null;
  expect(await catalog(id)).toEqual(data.slice(1, 101).map((m) => m.id));
  expect(await catalog(id, "/skip=100")).toEqual([data[101].id]);
  expect(await catalog(id, "/search=tt0111161")).toEqual([]);
  expect(await catalog(id, "--short")).toEqual([data[1].id]);
  for (const preset of ["--rated", "--shuffle"]) {
    const results = await catalog(id, preset);
    expect(results).toHaveLength(100);
    expect(results).not.toContain(film.id);
  }
  expect(reads).toBe(1);
});

it("hides detections on New titles independently of their source and restores them when cleared", async () => {
  seedImdbList();
  cache.seed(LIST_IDS[0], [film]);
  seedHistory("imdb", "ur1", film.id);
  db.insert("stremio_connections", {
    account_id: accountId,
    auth_key: encryptSecret("local-detections"),
  });
  server.use(
    http.post("https://api.strem.io/api/datastoreMeta", () =>
      HttpResponse.json({ result: [[film.id, 1]] }),
    ),
    http.post("https://api.strem.io/api/datastoreGet", () =>
      HttpResponse.json({
        result: [{ _id: film.id, type: "movie", state: { timesWatched: 1 } }],
      }),
    ),
  );
  expect(ids(await newTitles())).toEqual([film.id]);
  db.getTable("accounts")[0].new_titles_settings = {
    catalogTitle: "Stremlist New titles",
    sortOption: "detected_at-desc",
    displayMode: "movie",
    position: 0,
    catalogSettings: { hideWatched: true },
  };
  invalidateAccountContext(accountId);
  expect(ids(await newTitles())).toEqual([]);
  const source = await app.request(
    "/" + accountId + "/catalog/movie/wl-" + LIST_IDS[0] + "-movie.json",
  );
  expect(ids((await readJson(source, metasBody)).metas)).toEqual([film.id]);
  db.getTable("accounts")[0].new_titles_settings = null;
  invalidateAccountContext(accountId);
  expect(ids(await newTitles())).toEqual([film.id]);
});

it("leaves unknown IDs visible and isolates accounts even when one connection fails", async () => {
  const first = seedAccount();
  const second = seedAccount();
  for (const account of [first, second]) {
    db.insert("stremio_connections", {
      account_id: account.id,
      auth_key: encryptSecret(account.id),
    });
  }
  const titles = [film, movie("other-provider:123")];
  server.use(
    http.post("https://api.strem.io/api/datastoreMeta", async ({ request }) => {
      const body = await request.text();
      return body.includes(first.id)
        ? HttpResponse.json({ result: [[film.id, 1]] })
        : HttpResponse.json({ error: { code: 1 } });
    }),
    http.post("https://api.strem.io/api/datastoreGet", () =>
      HttpResponse.json({
        result: [{ _id: film.id, type: "movie", state: { timesWatched: 1 } }],
      }),
    ),
  );
  expect(await watchVisibility(first.id, true, titles)).toEqual({
    status: "partial",
    hidden: new Set([film.id]),
  });
  expect(await watchVisibility(second.id, true, titles)).toEqual({
    status: "unavailable",
    hidden: new Set(),
  });
  expect(await watchVisibility(first.id, false, titles)).toEqual({
    status: "ok",
    hidden: new Set(),
  });
});
it("counts movies and shows after hiding watched titles, including beyond the poster strip", async () => {
  const imdb = new FakeImdb();
  server.use(imdb.handler, cinemetaWithoutTitles);
  const account = seedAccount();
  db.insert("stremio_connections", {
    account_id: account.id,
    auth_key: encryptSecret("watch-preview-fixture"),
  });
  const shows = Array.from({ length: 14 }, (_, index) =>
    movie("tt" + String(2000000 + index), { type: "series" }),
  );
  imdb.watchlists.set("ur1000002", [film, movie("tt0068646"), ...shows]);
  server.use(
    http.post("https://api.strem.io/api/datastoreMeta", () =>
      HttpResponse.json({ result: [[film.id, 1]] }),
    ),
    http.post("https://api.strem.io/api/datastoreGet", () =>
      HttpResponse.json({
        result: [{ _id: film.id, type: "movie", state: { timesWatched: 1 } }],
      }),
    ),
  );
  const res = await app.request("/lists/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sortOption: "added_at-asc",
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000002",
      displayMode: "mixed",
      catalogSettings: { hideWatched: true, presets: ["rated"] },
    }),
  });
  expect(await res.json()).toMatchObject({
    ok: true,
    typeCounts: { movie: 2, series: 14 },
    watched: {
      count: 1,
      examples: [
        {
          id: film.id,
          type: "movie",
          name: film.name,
          poster: null,
          releaseInfo: null,
        },
      ],
    },
    catalogs: [
      { type: "mixed", total: 15, typeCounts: { movie: 1, series: 14 } },
      {
        type: "mixed",
        preset: "rated",
        total: 15,
        typeCounts: { movie: 1, series: 14 },
      },
    ],
  });
});

function storedRef(kind: string) {
  const [provider, form] = kind.split(":");
  if (provider === "imdb")
    return form.startsWith("chart/")
      ? "imdb:" + form.slice(6)
      : form.startsWith("ls")
        ? "ls99000001"
        : "ur99123456" + (form.endsWith("ratings") ? "/ratings" : "");
  if (provider === "justwatch") return "tl-tu-12653";
  if (kind === "plex:users/{user}/{list}") return "users/fixture/lists/123";
  if (kind === "plex:servers/{server}/{list}/{id}")
    return "servers/fixture/library/123";
  return form
    .replace("{slug}", "action")
    .replace("{user}", "fixture")
    .replace("{list}", "123")
    .replace("{id}", "123")
    .replace("{range}", "4-5")
    .replace("{token}", "abc12")
    .replace("{type}", "movies")
    .replace("{year}", "2020")
    .replace("{section}", "test");
}
for (const provider of PROVIDER_IDS) {
  const kinds = listTypes().filter((k) => k.startsWith(provider + ":"));
  it(
    "filters cached titles across all " +
      kinds.length +
      " " +
      provider +
      " list types",
    async () => {
      const { id } = seedAccount();
      if (kinds.some((k) => sourceRequiresConnection(provider, storedRef(k))))
        seedConnection(id, provider);
      db.insert("stremio_connections", {
        account_id: id,
        auth_key: encryptSecret("local-fixture"),
      });
      const unwatchedMovie = movie("tt1200001"),
        unwatchedSeries = movie("tt1200002", { type: "series" });
      server.use(
        http.post("https://api.strem.io/api/datastoreMeta", () =>
          HttpResponse.json({
            result: [
              [film.id, 1],
              [show.id, 1],
            ],
          }),
        ),
        http.post("https://api.strem.io/api/datastoreGet", () =>
          HttpResponse.json({
            result: [
              { _id: film.id, type: "movie", state: { timesWatched: 1 } },
              { _id: show.id, type: "series", state: { watched: bits } },
            ],
          }),
        ),
        http.get(
          "https://v3-cinemeta.strem.io/meta/series/" + show.id + ".json",
          () => HttpResponse.json({ meta: { videos: episodes.slice(0, 2) } }),
        ),
      );
      const rows = kinds.map((kind, position) => {
        const sourceRef = storedRef(kind);
        expect(listTypeOf(provider, sourceRef)).toBe(kind);
        const type = sourceTitleType(provider, sourceRef);
        const list = seedList(id, {
          source_ref: sourceRef,
          provider,
          position,
          display_mode: "mixed",
          catalog_settings: { hideWatched: true },
        });
        const data = [film, show, unwatchedMovie, unwatchedSeries].filter(
          (m) => !type || m.type === type,
        );
        cache.seed(list.id, data, new Date(), { provider, sourceRef });
        return {
          list,
          want: data
            .filter((t) => t.id !== film.id && t.id !== show.id)
            .map((t) => t.id),
          kind,
        };
      });
      for (const { list, want, kind } of rows) {
        const r = await app.request(
          "/" + id + "/catalog/mixed/wl-" + list.id + "-mixed.json",
        );
        const got = (await readJson(r, metasBody)).metas.map((t) => t.id);
        expect([kind, r.status, got]).toEqual([kind, 200, want]);
      }
    },
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("hides caught-up Trakt shows across pages even when the next episode is scheduled", async () => {
  vi.stubEnv("TRAKT_CLIENT_ID", "trakt-app");
  const { id } = seedAccount();
  seedConnection(id, "trakt");
  const behind = movie("tt31710249", { type: "series" });
  const caughtUpShow = movie("tt15203646", { type: "series" });
  const titles = [behind, caughtUpShow];
  server.use(
    http.get("https://api.trakt.tv/sync/watched/movies", () =>
      HttpResponse.json([]),
    ),
    http.get("https://api.trakt.tv/sync/watched/shows", ({ request }) => {
      const query = new URL(request.url).searchParams;
      const second = query.get("page") === "2";
      const episodes = second
        ? [{ number: 1 }, { number: 2 }]
        : [{ number: 1 }];
      return HttpResponse.json(
        [
          {
            show: { ids: { imdb: second ? caughtUpShow.id : behind.id } },
            seasons:
              query.get("extended") === "progress"
                ? [{ number: 1, episodes }]
                : undefined,
          },
        ],
        { headers: { "X-Pagination-Page-Count": "2" } },
      );
    }),
    ...titles.map((title) =>
      http.get(
        "https://v3-cinemeta.strem.io/meta/series/" + title.id + ".json",
        () => {
          const videos = episodes.map((e) => ({
            ...e,
            id: title.id + ":1:" + e.episode,
            released: e.episode === 3 ? "2099-01-01" : e.released,
          }));
          return HttpResponse.json({ meta: { videos } });
        },
      ),
    ),
  );
  expect(await watchVisibility(id, ["trakt"], titles)).toEqual({
    status: "ok",
    hidden: new Set([caughtUpShow.id]),
  });
});

it("combines episodes across accounts and keeps filtering if a source is disconnected", async () => {
  vi.stubEnv("TRAKT_CLIENT_ID", "trakt-app");
  const { id } = seedAccount();
  seedConnection(id, "trakt");
  db.insert("stremio_connections", {
    account_id: id,
    auth_key: encryptSecret("history-union"),
  });
  const series = movie("tt13668894", { type: "series" });
  const titles = [film, series];
  const videos = episodes.map((e) => ({
    ...e,
    id: e.id.replace(show.id, series.id),
  }));
  server.use(
    http.get("https://api.trakt.tv/sync/watched/movies", () =>
      HttpResponse.json([{ movie: { ids: { imdb: film.id } } }]),
    ),
    http.get("https://api.trakt.tv/sync/watched/shows", () =>
      HttpResponse.json([
        {
          show: { ids: { imdb: series.id } },
          seasons: [{ number: 1, episodes: [{ number: 3 }] }],
        },
      ]),
    ),
    http.post("https://api.strem.io/api/datastoreMeta", () =>
      HttpResponse.json({ result: [[series.id, 3]] }),
    ),
    http.post("https://api.strem.io/api/datastoreGet", () =>
      HttpResponse.json({
        result: [
          {
            _id: series.id,
            type: "series",
            state: { watched: bits.replace(show.id, series.id) },
          },
        ],
      }),
    ),
    http.get(
      "https://v3-cinemeta.strem.io/meta/series/" + series.id + ".json",
      () => HttpResponse.json({ meta: { videos } }),
    ),
  );
  expect((await watchVisibility(id, true, titles)).hidden.size).toBe(0);
  expect((await watchVisibility(id, ["trakt"], titles)).hidden).toEqual(
    new Set([film.id]),
  );
  expect(await watchVisibility(id, ["stremio", "trakt"], titles)).toEqual({
    status: "ok",
    hidden: new Set([film.id, series.id]),
  });
  expect(await watchVisibility(id, ["trakt", "simkl"], titles)).toEqual({
    status: "partial",
    hidden: new Set([film.id]),
    missingSources: ["simkl"],
  });
});

it("deduplicates Simkl and MDBList movies and keeps a series with only season records visible", async () => {
  vi.stubEnv("SIMKL_CLIENT_ID", "simkl-app");
  vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
  const { id } = seedAccount();
  seedConnection(id, "simkl");
  seedConnection(id, "mdblist");
  const extra = movie("tt0121766");
  server.use(
    http.get("https://api.simkl.com/sync/activities", () =>
      HttpResponse.json({ all: "2026-01-02T00:00:00Z" }),
    ),
    http.get("https://api.simkl.com/sync/all-items/:kind", ({ params }) =>
      HttpResponse.json(
        params.kind === "movies"
          ? {
              movies: [
                {
                  status: "completed",
                  movie: { ids: { imdb: film.id, simkl: 1 } },
                },
              ],
            }
          : {},
      ),
    ),
    http.get("https://api.mdblist.com/sync/watched", () =>
      HttpResponse.json({
        movies: [film, extra].map((t) => ({ movie: { ids: { imdb: t.id } } })),
        seasons: [{ season: { number: 1, show: { ids: { imdb: show.id } } } }],
      }),
    ),
    http.get(
      "https://v3-cinemeta.strem.io/meta/series/" + show.id + ".json",
      () => HttpResponse.json({ meta: { videos: episodes } }),
    ),
  );
  const titles = [film, extra, show];
  expect(await watchVisibility(id, ["simkl"], titles)).toEqual({
    status: "ok",
    hidden: new Set([film.id]),
  });
  expect(await watchVisibility(id, ["simkl", "mdblist"], titles)).toEqual({
    status: "partial",
    hidden: new Set([film.id, extra.id]),
  });
});

it("keeps confirmed movies hidden when episode lookups exceed the deadline", async () => {
  const slowShows = Array.from({ length: 6 }, (_, i) =>
    movie("tt" + (2000000 + i), { type: "series" }),
  );
  const controller = new AbortController();
  const titles = [...slowShows, film];
  const result = fromLibrary(
    titles,
    [],
    () => new Promise<never>(() => {}),
    Date.now(),
    controller.signal,
    { watched: new Set(titles.map((t) => t.id)), episodes: new Set() },
  );
  controller.abort();
  expect(await result).toEqual({
    status: "partial",
    hidden: new Set([film.id]),
  });
});

it("rejects empty, duplicate or unknown history sources", () => {
  for (const hideWatched of [
    [],
    ["trakt", "trakt"],
    ["plex"],
    ["stremio", "bad"],
    false,
  ]) {
    expect(catalogSettingsSchema.safeParse({ hideWatched }).success).toBe(
      false,
    );
  }
});
it("keeps Trakt history private and ignores a disabled source even after a successful read", async () => {
  vi.stubEnv("TRAKT_CLIENT_ID", "trakt-app");
  const first = seedAccount();
  const other = seedAccount();
  seedConnection(first.id, "trakt");
  let reads = 0;
  server.use(
    http.get("https://api.trakt.tv/sync/watched/movies", () => {
      reads++;
      return HttpResponse.json([{ movie: { ids: { imdb: film.id } } }]);
    }),
    http.get("https://api.trakt.tv/sync/watched/shows", () =>
      HttpResponse.json([]),
    ),
  );
  expect(
    (await watchVisibility(first.id, ["trakt"], [film])).hidden.has(film.id),
  ).toBe(true);
  expect((await watchVisibility(null, ["trakt"], [film])).hidden.size).toBe(0);
  expect((await watchVisibility(other.id, ["trakt"], [film])).hidden.size).toBe(
    0,
  );
  vi.stubEnv("DISABLED_PROVIDERS", "trakt");
  expect((await watchVisibility(first.id, ["trakt"], [film])).hidden.size).toBe(
    0,
  );
  expect(reads).toBe(1);
});

it("checks 60 watched shows of two catalogs with 20 reads at once in all", async () => {
  const shows = Array.from({ length: 60 }, (_, index) =>
    movie(`tt99${String(index).padStart(5, "0")}`, { type: "series" }),
  );
  let reading = 0;
  let mostAtOnce = 0;
  server.use(
    http.get(
      "https://v3-cinemeta.strem.io/meta/series/:id",
      async ({ params }) => {
        reading += 1;
        mostAtOnce = Math.max(mostAtOnce, reading);
        await new Promise((resolve) => setTimeout(resolve, 10));
        reading -= 1;
        const id = String(params.id).replace(".json", "");
        return HttpResponse.json({
          meta: {
            videos: [
              {
                id: `${id}:1:1`,
                season: 1,
                episode: 1,
                released: "2022-01-01",
              },
            ],
          },
        });
      },
    ),
  );
  const startedAt = performance.now();
  const results = await Promise.all(
    [shows.slice(0, 30), shows.slice(30)].map((titles) =>
      fromLibrary(titles, [], undefined, day(2), AbortSignal.timeout(5000), {
        watched: new Set(titles.map(({ id }) => id)),
        episodes: new Set(titles.map(({ id }) => `${id}:1:1`)),
      }),
    ),
  );
  for (const result of results) {
    expect(result.status).toBe("ok");
    expect(result.hidden.size).toBe(30);
  }
  expect(mostAtOnce).toBeLessThanOrEqual(20);
  expect(performance.now() - startedAt).toBeLessThan(1500);
});
