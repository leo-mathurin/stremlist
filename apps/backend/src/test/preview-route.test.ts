import { http, HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";
import app from "../index.js";
import {
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "./helpers/account.fixture.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import { postJson } from "./helpers/config-api.js";
import {
  cinemetaWithoutTitles,
  FakeImdb,
  IMDB_GRAPHQL,
  imdbRequest,
} from "./helpers/imdb.test-utils.js";
import { readJson } from "./helpers/json.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db, resetRpc, rpcCallsOf } from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { resetR2 } from "./helpers/r2.test-utils.js";
import { clearTrendingReads } from "../providers/simkl/trending.js";
import { resetPreviewReadings } from "../services/list-preview.js";
import { FakeTrakt, useTraktApp } from "./helpers/trakt.test-utils.js";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();

const TITLE = movie("tt0111161", { name: "The Shawshank Redemption" });
const GODFATHER = movie("tt0068646", { name: "The Godfather" });

function preview(body: Record<string, unknown>) {
  return app.request("/lists/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sortOption: "added_at-asc", ...body }),
  });
}

function letterboxdPage(ids: number[]) {
  return `<html><head><title>A list • Letterboxd</title></head><body><h1>A list</h1><ul class="poster-list -grid">${ids.map((id) => `<li data-postered-identifier='{"uid":"film:${id}"}' data-item-slug="film-${id}" data-item-name="Film ${id} (2000)"></li>`).join("")}</ul></body></html>`;
}

const queuedBody = z.object({
  ok: z.literal(false),
  reason: z.literal("queued"),
  provider: z.literal("letterboxd"),
  waitMs: z.number(),
  retryMs: z.number(),
  ticket: z.string(),
});

let now = Date.parse("2026-11-01T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  now += 24 * 60 * 60_000;
  vi.setSystemTime(now);
  useTraktApp();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  resetPreviewReadings();
  clearTrendingReads();
  imdb.reset();
  trakt.reset();
  server.use(imdb.handler, trakt.handler, cinemetaWithoutTitles);
  imdb.titles.set(TITLE.id, TITLE);
  imdb.titles.set(GODFATHER.id, GODFATHER);
  trakt.serve("/users/me/watchlist", [TITLE]);
  trakt.serve("/users/someone/watchlist", [TITLE]);
  trakt.serve("/users/a/watchlist", [TITLE]);
  trakt.serve("/users/me/watched/movies", [TITLE]);
  trakt.serve("/users/me/watched/shows", []);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /lists/preview", () => {
  it("previews movies and shows in a single sorted catalog", async () => {
    const show = movie("tt0903747", { name: "Breaking Bad", type: "series" });
    imdb.watchlists.set("ur1000001", [TITLE, show]);
    const res = await preview({
      provider: "imdb",
      sourceRef: "ur1000001",
      displayMode: "mixed",
      sortOption: "title-asc",
    });
    expect(await res.json()).toMatchObject({
      ok: true,
      typeCounts: { movie: 1, series: 1 },
      catalogs: [
        {
          type: "mixed",
          total: 2,
          titles: [
            { type: "series", id: show.id },
            { type: "movie", id: TITLE.id },
          ],
        },
      ],
    });
  });

  it("warms the chosen locale after preview without blocking it, changing preview text or writing a List", async () => {
    vi.stubEnv("TMDB_API_KEY", "test");
    const ref = "ls1234567";
    imdb.lists.set(ref, [TITLE, GODFATHER]);
    const hold = Promise.withResolvers<void>();
    const calls: string[] = [];
    server.use(
      http.get("https://api.themoviedb.org/3/find/:id", async ({ request }) => {
        const language = new URL(request.url).searchParams.get("language");
        if (language) {
          calls.push(language);
          await hold.promise;
        }
        return HttpResponse.json({
          movie_results: [{ title: "Traduit", poster_path: "/film.jpg" }],
        });
      }),
    );
    const body = {
      provider: "imdb",
      sourceRef: ref,
      metadataLanguage: "fr-FR",
    };
    try {
      expect(await (await preview(body)).json()).toMatchObject({
        ok: true,
        catalogs: [
          { titles: [{ name: TITLE.name }, { name: GODFATHER.name }] },
          { titles: [] },
        ],
      });
    } finally {
      hold.resolve();
    }
    await background.settle();
    expect(calls).toEqual(["fr-FR", "fr-FR"]);
    expect(db.getTable("title_translations")).toHaveLength(2);
    expect(db.getTable("list_sync_status")).toHaveLength(0);
    expect(db.getTable("lists")).toHaveLength(0);
    await preview(body);
    await preview({ ...body, metadataLanguage: "en-US" });
    await preview({ ...body, metadataLanguage: "stremio" });
    await preview({
      ...body,
      displayMode: "series",
      metadataLanguage: "it-IT",
    });
    await background.settle();
    expect(calls).toHaveLength(2);
    expect(
      (await preview({ ...body, metadataLanguage: "unsupported" })).status,
    ).toBe(400);
  });

  it("looks up only the posters that the page asks for", async () => {
    vi.stubEnv("TMDB_API_KEY", "test");
    vi.stubEnv("TVDB_API_KEY", "test");
    const hosts: string[] = [];
    server.use(
      http.get("https://api.themoviedb.org/3/find/:id", ({ request }) => {
        hosts.push(new URL(request.url).host);
        return HttpResponse.json({
          movie_results: [{ poster_path: "/film.jpg" }],
        });
      }),
      http.post("https://api4.thetvdb.com/v4/login", () =>
        HttpResponse.json({ data: { token: "token" } }),
      ),
      http.get(
        "https://api4.thetvdb.com/v4/search/remoteid/:id",
        ({ request }) => {
          hosts.push(new URL(request.url).host);
          return HttpResponse.json({ data: [] });
        },
      ),
    );
    const ref = "ls8300103";
    imdb.lists.set(ref, [TITLE]);
    const tile = async (body: Record<string, unknown>) => {
      hosts.length = 0;
      const { catalogs } = z
        .object({
          catalogs: z.array(z.object({ titles: z.array(z.looseObject({})) })),
        })
        .parse(
          await (
            await preview({
              provider: "imdb",
              sourceRef: ref,
              displayMode: "movie",
              ...body,
            })
          ).json(),
        );
      return catalogs[0].titles[0];
    };

    const plain = await tile({ posterLookup: null });
    expect(plain).toMatchObject({ id: TITLE.id });
    expect(plain).not.toHaveProperty("tmdbPoster");
    expect(plain).not.toHaveProperty("tvdbPoster");
    expect(hosts).toEqual([]);

    const tmdb = await tile({ posterLookup: "tmdb" });
    expect(tmdb.tmdbPoster).toMatch(/film\.jpg$/);
    expect(tmdb).not.toHaveProperty("tvdbPoster");
    expect(hosts).toEqual(["api.themoviedb.org"]);

    const olderPage = await tile({});
    expect(olderPage.tmdbPoster).toMatch(/film\.jpg$/);
    expect(olderPage.tvdbPoster).toBeNull();
    expect(hosts).toEqual(["api4.thetvdb.com"]);
  });

  it("prepares only the first matching page per type, in the chosen order and language", async () => {
    vi.stubEnv("TMDB_API_KEY", "test");
    const ref = "ls8300101";
    const films = Array.from({ length: 101 }, (_, i) =>
      movie("tt" + String(8300100 + i), { genres: ["Drama"] }),
    );
    const series = movie("tt8900000", { type: "series", genres: ["Drama"] });
    imdb.lists.set(ref, [
      ...films,
      series,
      movie("tt8900001", { genres: ["Comedy"] }),
    ]);
    for (const entry of films.slice(1, 100)) {
      db.insert("title_translations", {
        imdb_id: entry.id,
        language: "fr-FR",
        title: "Traduit",
        description: null,
        poster_path: null,
        checked_at: new Date().toISOString(),
      });
    }
    const calls: string[] = [];
    server.use(
      http.get(
        "https://api.themoviedb.org/3/find/:id",
        ({ request, params }) => {
          if (new URL(request.url).searchParams.get("language") === "fr-FR")
            calls.push(String(params.id));
          return HttpResponse.json({
            movie_results: [{ title: "Traduit", poster_path: "/local.jpg" }],
          });
        },
      ),
    );
    const response = await preview({
      provider: "imdb",
      sourceRef: ref,
      sortOption: "added_at-desc",
      metadataLanguage: "fr-FR",
      catalogSettings: { genres: ["Drama"] },
    });
    expect(response.status).toBe(200);
    await background.settle();
    expect(calls.sort()).toEqual([films[100].id, series.id].sort());
  });

  it("caps speculative translation lookups after a cold preview, even if it is opened twice", async () => {
    vi.stubEnv("TMDB_API_KEY", "test");
    const ref = "ls8300102";
    const films = Array.from({ length: 100 }, (_, i) =>
      movie("tt" + String(8200100 + i)),
    );
    imdb.lists.set(ref, films);
    for (const entry of films.slice(0, 12)) {
      db.insert("title_posters", {
        imdb_id: entry.id,
        source: "tmdb",
        poster: "/default.jpg",
        checked_at: new Date().toISOString(),
      });
    }
    const calls: string[] = [];
    const hold = Promise.withResolvers<void>();
    server.use(
      http.get(
        "https://api.themoviedb.org/3/find/:id",
        async ({ request, params }) => {
          if (new URL(request.url).searchParams.get("language") === "fr-FR") {
            calls.push(String(params.id));
            await hold.promise;
          }
          return HttpResponse.json({
            movie_results: [{ title: "Traduit", poster_path: "/local.jpg" }],
          });
        },
      ),
    );
    const body = {
      provider: "imdb",
      sourceRef: ref,
      metadataLanguage: "fr-FR",
    };
    try {
      const both = await Promise.all([preview(body), preview(body)]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
    } finally {
      hold.resolve();
    }
    await background.settle();
    expect(calls.sort()).toEqual(
      films
        .slice(0, 12)
        .map((m) => m.id)
        .sort(),
    );
  });

  it("previews every Source list of a merged List, through the Account's Connection", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt", { accessToken: "token-of-account" });
    imdb.watchlists.set("ur1000001", [TITLE, GODFATHER]);

    const res = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
      mergedSources: [{ provider: "trakt", sourceRef: "me/watchlist" }],
      sortOption: "title-asc",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, titleCount: 2 });
    expect(
      trakt.requestsOf("/users/me/watchlist").map((request) => request.token),
    ).toEqual(["token-of-account"]);
  });

  it("answers with the queue state while a Source list waits for Letterboxd, then previews with the same ticket", async () => {
    vi.stubEnv("LETTERBOXD_MAX_RPS", "0.025");
    server.use(
      http.get("https://letterboxd.com/:user/watchlist/", () =>
        HttpResponse.text(letterboxdPage([1])),
      ),
      http.post("https://query-next.wikidata.org/sparql", () =>
        HttpResponse.json({
          results: {
            bindings: [
              { external: { value: "film-1" }, imdb: { value: TITLE.id } },
            ],
          },
        }),
      ),
    );
    const first = await preview({
      provider: "letterboxd",
      sourceRef: "users/bob/watchlist",
    });
    expect(first.status).toBe(200);
    const turnsBefore = rpcCallsOf("letterboxd_take_turn").length;
    const list = {
      provider: "letterboxd",
      sourceRef: "users/alice/watchlist",
      mergedSources: [{ provider: "trakt", sourceRef: "users/a/watchlist" }],
    };

    const queued = await readJson(await preview(list), queuedBody);
    expect(queued).toEqual({
      ok: false,
      reason: "queued",
      provider: "letterboxd",
      waitMs: 40_000,
      retryMs: 15_000,
      ticket: queued.ticket,
    });
    vi.setSystemTime(Date.now() + 40_000);
    const ready = await preview({ ...list, ticket: queued.ticket });
    expect(await ready.json()).toMatchObject({ ok: true, titleCount: 1 });
    expect(
      rpcCallsOf("letterboxd_take_turn")
        .slice(turnsBefore)
        .filter((args) => args.p_priority === "first")
        .map((args) => args.p_ticket),
    ).toEqual([null, queued.ticket]);
    expect(trakt.requestsOf("/users/a/watchlist")).toHaveLength(1);
  });

  it("refuses more than five Source lists, like a save", async () => {
    const res = await preview({
      provider: "imdb",
      sourceRef: "ur1000001",
      mergedSources: Array.from({ length: 5 }, (_, index) => ({
        provider: "imdb",
        sourceRef: `ls10000000${index}`,
      })),
    });

    expect(res.status).toBe(400);
  });

  it("previews a public Source list without an Account", async () => {
    const res = await preview({
      provider: "trakt",
      sourceRef: "users/someone/watchlist",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      titleCount: 1,
      catalogs: [
        {
          type: "movie",
          preset: null,
          total: 1,
          titles: [{ id: TITLE.id, name: TITLE.name }],
        },
        { type: "series", preset: null, total: 0, titles: [] },
      ],
      unresolved: { count: 0, notCheckedYet: 0, entries: [] },
    });
    expect(trakt.requests.map(({ path, token }) => ({ path, token }))).toEqual([
      { path: "/users/someone/watchlist", token: null },
    ]);
  });

  it("reuses the saved details of a List, but shows what its Provider lists now", async () => {
    const source = { provider: "trakt", sourceRef: "users/someone/watchlist" };
    const owner = seedAccount();
    const list = seedList(owner.id, {
      provider: "trakt",
      source_ref: source.sourceRef,
    });
    const REMOVED = movie("tt0109830", { name: "Forrest Gump" });
    const enrichedAt = new Date(now - 60_000).toISOString();
    cache.seed(
      list.id,
      [
        { ...TITLE, enrichedAt },
        { ...REMOVED, enrichedAt },
      ],
      new Date(now),
      source,
    );
    trakt.serve("/users/someone/watchlist", [TITLE, GODFATHER]);
    const askedTitles = () =>
      imdb.requests.flatMap(({ variables }) => variables.ids ?? []);

    expect(
      await (await preview({ accountKey: owner.id, ...source })).json(),
    ).toMatchObject({
      ok: true,
      titleCount: 2,
      catalogs: [
        {
          titles: [
            { id: TITLE.id, name: TITLE.name },
            { id: GODFATHER.id, name: GODFATHER.name },
          ],
        },
        { titles: [] },
      ],
    });
    expect(askedTitles()).toEqual([GODFATHER.id]);
  });

  it("does not reuse the saved details of another Account's List", async () => {
    const source = { provider: "trakt", sourceRef: "users/someone/watchlist" };
    const owner = seedAccount();
    const list = seedList(owner.id, {
      provider: "trakt",
      source_ref: source.sourceRef,
    });
    cache.seed(
      list.id,
      [{ ...TITLE, name: "Private", enrichedAt: new Date(now).toISOString() }],
      new Date(now),
      source,
    );

    for (const [accountKey, name] of [
      [owner.id, "Private"],
      [seedAccount().id, TITLE.name],
      [undefined, TITLE.name],
    ]) {
      expect(
        await (await preview({ accountKey, ...source })).json(),
      ).toMatchObject({ catalogs: [{ titles: [{ name }] }, {}] });
    }
  });

  it.each([200, 503])(
    "drops the saved reading of a public List after a manual refresh (Trakt %i)",
    async (status) => {
      const path = "/users/someone/watchlist";
      const source = {
        provider: "trakt",
        sourceRef: "users/someone/watchlist",
      };
      const owner = seedAccount();
      const list = seedList(owner.id, {
        provider: "trakt",
        source_ref: source.sourceRef,
      });
      cache.seed(list.id, [TITLE], new Date(now), source);
      const titles = async () => {
        const res = await preview({ accountKey: owner.id, ...source });
        return readJson(res, z.object({ titleCount: z.number() }));
      };
      expect(await titles()).toMatchObject({ titleCount: 1 });

      vi.setSystemTime(now + 60_000);
      trakt.serve(path, [TITLE, GODFATHER]);
      if (status !== 200) trakt.fail(path, status);
      await app.request(`/${owner.id}/refresh`, { method: "POST" });
      trakt.serve(path, [TITLE, GODFATHER]);

      expect(await titles()).toMatchObject({ titleCount: 2 });
    },
  );

  it("reads a saved public List again once its Account is connected", async () => {
    const source = { provider: "trakt", sourceRef: "users/someone/watchlist" };
    const owner = seedAccount();
    seedList(owner.id, { provider: "trakt", source_ref: source.sourceRef });
    const tokens = () =>
      trakt.requestsOf("/users/someone/watchlist").map(({ token }) => token);

    await preview({ accountKey: owner.id, ...source });
    await preview({ accountKey: owner.id, ...source });
    expect(tokens()).toEqual([null]);

    seedConnection(owner.id, "trakt", { accessToken: "token-of-owner" });
    await preview({ accountKey: owner.id, ...source });
    expect(tokens()).toEqual([null, "token-of-owner"]);
  });

  it("reads through the Connection of a private Account", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt", { accessToken: "token-of-account" });

    const res = await preview({
      accountKey: account.id,
      provider: "trakt",
      sourceRef: "me/history",
    });

    expect(await res.json()).toMatchObject({ ok: true, titleCount: 1 });
    expect(trakt.requests.map(({ path, token }) => ({ path, token }))).toEqual(
      expect.arrayContaining([
        { path: "/users/me/watched/movies", token: "token-of-account" },
        { path: "/users/me/watched/shows", token: "token-of-account" },
      ]),
    );
    expect(trakt.requests).toHaveLength(2);
  });

  it("never reads through a Connection for a Legacy alias", async () => {
    const account = seedLegacyAccount("ur12345678");
    seedConnection(account.id, "trakt");

    const res = await preview({
      accountKey: "ur12345678",
      provider: "trakt",
      sourceRef: "me/history",
    });

    expect(await res.json()).toEqual({
      ok: false,
      reason: "needs_connection",
    });
    expect(trakt.requests).toEqual([]);
  });

  it("treats an unknown Account key like a new setup", async () => {
    const res = await preview({
      accountKey: "sl_0000000000000000000000",
      provider: "trakt",
      sourceRef: "users/someone/watchlist",
    });

    expect(await res.json()).toMatchObject({ ok: true });
    expect(trakt.requests.map(({ path, token }) => ({ path, token }))).toEqual([
      { path: "/users/someone/watchlist", token: null },
    ]);
  });

  it("refuses a malformed request", async () => {
    const unknownProvider = await preview({
      provider: "netflix",
      sourceRef: "x",
    });
    const badSort = await preview({
      provider: "trakt",
      sourceRef: "users/someone/watchlist",
      sortOption: "loudness-desc",
    });
    const badKey = await preview({
      accountKey: "not-a-key",
      provider: "trakt",
      sourceRef: "users/someone/watchlist",
    });

    expect(unknownProvider.status).toBe(400);
    expect(badSort.status).toBe(400);
    expect(badKey.status).toBe(400);
  });

  it("shows newly added titles right after a manual refresh without re-reading the Provider", async () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    seedList(account.id, { provider: "imdb", source_ref: "ur1000001" });
    imdb.watchlists.set("ur1000001", [TITLE]);

    const first = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await first.json()).toMatchObject({
      ok: true,
      titleCount: 1,
      catalogs: [{ titles: [{ id: TITLE.id }] }, { titles: [] }],
    });
    expect(imdb.requests).toHaveLength(1);

    imdb.watchlists.set("ur1000001", [TITLE, GODFATHER]);
    const refreshRes = await app.request(`/${account.id}/refresh`, {
      method: "POST",
    });
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      ok: true,
      refreshed: 1,
      failed: 0,
    });
    expect(imdb.requests).toHaveLength(2);

    const second = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await second.json()).toMatchObject({
      ok: true,
      titleCount: 2,
      catalogs: [
        { titles: [{ id: TITLE.id }, { id: GODFATHER.id }] },
        { titles: [] },
      ],
    });
    expect(imdb.requests).toHaveLength(2);
  });

  it("shows newly added titles for a connected list right after a manual refresh", async () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    seedConnection(account.id, "trakt", { accessToken: "token-of-account" });
    seedList(account.id, { provider: "trakt", source_ref: "me/watchlist" });

    const first = await preview({
      accountKey: account.id,
      provider: "trakt",
      sourceRef: "me/watchlist",
    });
    expect(await first.json()).toMatchObject({
      ok: true,
      titleCount: 1,
    });
    expect(trakt.requestsOf("/users/me/watchlist")).toHaveLength(1);

    trakt.serve("/users/me/watchlist", [TITLE, GODFATHER]);
    const refreshRes = await app.request(`/${account.id}/refresh`, {
      method: "POST",
    });
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      ok: true,
      refreshed: 1,
      failed: 0,
    });
    expect(trakt.requestsOf("/users/me/watchlist")).toHaveLength(2);

    const second = await preview({
      accountKey: account.id,
      provider: "trakt",
      sourceRef: "me/watchlist",
    });
    expect(await second.json()).toMatchObject({
      ok: true,
      titleCount: 2,
      catalogs: [
        { titles: [{ id: TITLE.id }, { id: GODFATHER.id }] },
        { titles: [] },
      ],
    });
    expect(trakt.requestsOf("/users/me/watchlist")).toHaveLength(2);
  });

  it("forgets a cached preview reading when a manual refresh fails", async () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    seedList(account.id, { provider: "imdb", source_ref: "ur1000001" });
    imdb.watchlists.set("ur1000001", [TITLE]);

    const first = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await first.json()).toMatchObject({ ok: true, titleCount: 1 });

    imdb.watchlists.set("ur1000001", "private");
    const refreshRes = await app.request(`/${account.id}/refresh`, {
      method: "POST",
    });
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      ok: true,
      refreshed: 0,
      failed: 1,
    });

    const second = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await second.json()).toEqual({ ok: false, reason: "private" });
  });

  it("bypasses a stale preview cached during a refresh on another instance", async () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    seedList(account.id, { provider: "imdb", source_ref: "ur1000001" });
    imdb.watchlists.set("ur1000001", [TITLE]);

    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    let refreshFetches = 0;
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        refreshFetches += 1;
        if (refreshFetches === 1) {
          refreshStarted.resolve();
          await releaseRefresh.promise;
          imdb.watchlists.set("ur1000001", [TITLE, GODFATHER]);
        }
        return imdb.answer(request);
      }),
    );

    const refreshPending = app.request(`/${account.id}/refresh`, {
      method: "POST",
    });
    await refreshStarted.promise;

    vi.setSystemTime(Date.now() + 2_000);
    const duringAt = Date.now();
    const duringRefresh = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await duringRefresh.json()).toMatchObject({
      ok: true,
      titleCount: 1,
    });

    vi.setSystemTime(Date.now() + 2_000);
    releaseRefresh.resolve();
    const refreshRes = await refreshPending;
    expect(refreshRes.status).toBe(200);
    const accountRow = db
      .getTable("accounts")
      .find((entry) => entry.id === account.id);
    if (!accountRow || typeof accountRow.last_fetched_at !== "string") {
      throw new Error("Account refresh timestamp missing");
    }
    const completedAt = Date.parse(accountRow.last_fetched_at);
    expect(completedAt).toBeGreaterThan(duringAt);

    resetPreviewReadings();
    imdb.watchlists.set("ur1000001", [TITLE]);
    vi.setSystemTime(duringAt);
    accountRow.last_fetched_at = tenMinutesAgo;
    expect(
      await (
        await preview({
          accountKey: account.id,
          provider: "imdb",
          sourceRef: "ur1000001",
        })
      ).json(),
    ).toMatchObject({ ok: true, titleCount: 1 });

    vi.setSystemTime(completedAt + 500);
    accountRow.last_fetched_at = new Date(completedAt).toISOString();
    imdb.watchlists.set("ur1000001", [TITLE, GODFATHER]);

    const afterRefresh = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await afterRefresh.json()).toMatchObject({
      ok: true,
      titleCount: 2,
      catalogs: [
        { titles: [{ id: TITLE.id }, { id: GODFATHER.id }] },
        { titles: [] },
      ],
    });

    const fetchesBeforeReuse = refreshFetches;
    const reused = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await reused.json()).toMatchObject({ ok: true, titleCount: 2 });
    expect(refreshFetches).toBe(fetchesBeforeReuse);
  });

  it("evicts a stale preview on another instance when every list failed to refresh", async () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    const list = seedList(account.id, {
      provider: "imdb",
      source_ref: "ur1000001",
    });
    imdb.watchlists.set("ur1000001", [TITLE]);

    expect(
      await (
        await preview({
          accountKey: account.id,
          provider: "imdb",
          sourceRef: "ur1000001",
        })
      ).json(),
    ).toMatchObject({ ok: true, titleCount: 1 });

    vi.setSystemTime(Date.now() + 10_000);
    db.insert("list_sync_status", {
      list_id: list.id,
      provider: "imdb",
      source_ref: "ur1000001",
      last_attempt_at: new Date().toISOString(),
      last_success_at: tenMinutesAgo,
      failure_reason: "private",
      failing_since: new Date().toISOString(),
    });
    imdb.watchlists.set("ur1000001", "private");

    const afterFailure = await preview({
      accountKey: account.id,
      provider: "imdb",
      sourceRef: "ur1000001",
    });
    expect(await afterFailure.json()).toEqual({ ok: false, reason: "private" });
  });

  it("passes forceRefresh to the Provider adapter when replacing a reading past the refresh cutoff", async () => {
    vi.stubEnv("SIMKL_CLIENT_ID", "test-simkl-client");
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    seedList(account.id, {
      provider: "simkl",
      source_ref: "trending/movies",
    });
    let simklFetches = 0;
    let items = [{ title: TITLE.name, ids: { simkl_id: 1, imdb: TITLE.id } }];
    server.use(
      http.get(
        "https://data.simkl.in/discover/trending/movies/week_100.json",
        () => {
          simklFetches += 1;
          return HttpResponse.json(items);
        },
      ),
    );

    const first = await preview({
      accountKey: account.id,
      provider: "simkl",
      sourceRef: "trending/movies",
    });
    expect(await first.json()).toMatchObject({ ok: true, titleCount: 1 });
    expect(simklFetches).toBe(1);

    vi.setSystemTime(Date.now() + 10_000);
    items = [
      { title: TITLE.name, ids: { simkl_id: 1, imdb: TITLE.id } },
      { title: GODFATHER.name, ids: { simkl_id: 2, imdb: GODFATHER.id } },
    ];
    const accountRow = db
      .getTable("accounts")
      .find((entry) => entry.id === account.id);
    if (!accountRow) throw new Error("Account missing");
    accountRow.last_fetched_at = new Date().toISOString();

    const second = await preview({
      accountKey: account.id,
      provider: "simkl",
      sourceRef: "trending/movies",
    });
    expect(await second.json()).toMatchObject({
      ok: true,
      titleCount: 2,
      catalogs: [
        { titles: [{ id: TITLE.id }, { id: GODFATHER.id }] },
        { titles: [] },
      ],
    });
    expect(simklFetches).toBe(2);
  });

  it("applies the refresh cutoff to Simkl's cached chart even after the preview reading expires", async () => {
    vi.stubEnv("SIMKL_CLIENT_ID", "test-simkl-client");
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const account = seedAccount({ last_fetched_at: tenMinutesAgo });
    seedList(account.id, {
      provider: "simkl",
      source_ref: "trending/movies",
    });
    let simklFetches = 0;
    let items = [{ title: TITLE.name, ids: { simkl_id: 1, imdb: TITLE.id } }];
    server.use(
      http.get(
        "https://data.simkl.in/discover/trending/movies/week_100.json",
        () => {
          simklFetches += 1;
          return HttpResponse.json(items);
        },
      ),
    );

    const first = await preview({
      accountKey: account.id,
      provider: "simkl",
      sourceRef: "trending/movies",
    });
    expect(await first.json()).toMatchObject({ ok: true, titleCount: 1 });
    expect(simklFetches).toBe(1);

    vi.setSystemTime(Date.now() + 6 * 60_000);
    items = [
      { title: TITLE.name, ids: { simkl_id: 1, imdb: TITLE.id } },
      { title: GODFATHER.name, ids: { simkl_id: 2, imdb: GODFATHER.id } },
    ];
    const accountRow = db
      .getTable("accounts")
      .find((entry) => entry.id === account.id);
    if (!accountRow) throw new Error("Account missing");
    accountRow.last_fetched_at = new Date().toISOString();

    const afterExpiry = await preview({
      accountKey: account.id,
      provider: "simkl",
      sourceRef: "trending/movies",
    });
    expect(await afterExpiry.json()).toMatchObject({
      ok: true,
      titleCount: 2,
      catalogs: [
        { titles: [{ id: TITLE.id }, { id: GODFATHER.id }] },
        { titles: [] },
      ],
    });
    expect(simklFetches).toBe(2);

    vi.setSystemTime(Date.now() + 6 * 60_000);
    const reusedSimklCache = await preview({
      accountKey: account.id,
      provider: "simkl",
      sourceRef: "trending/movies",
    });
    expect(await reusedSimklCache.json()).toMatchObject({
      ok: true,
      titleCount: 2,
    });
    expect(simklFetches).toBe(2);
  });
});

describe("POST /lists/preview after POST /links/resolve", () => {
  const input = "https://www.imdb.com/list/ls123456789/";
  const list = { provider: "imdb", sourceRef: "ls123456789" };
  const resolve = () => postJson("/links/resolve", { input });
  const listReads = () => imdb.requestsOf("ListPage").length;

  it("joins the read that the link check started", async () => {
    imdb.lists.set("ls123456789", [TITLE, GODFATHER]);

    const held = Promise.withResolvers<undefined>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { operationName } = imdbRequest.parse(
          await request.clone().json(),
        );
        const answer = await imdb.answer(request);
        if (operationName === "ListPage") await held.promise;
        return answer;
      }),
    );

    expect(await (await resolve()).json()).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(listReads()).toBe(1));
    const joined = preview(list);
    expect(await (await resolve()).json()).toMatchObject({ ok: true });
    expect(listReads()).toBe(1);
    held.resolve(undefined);

    expect(await (await joined).json()).toMatchObject({
      ok: true,
      titleCount: 2,
    });
    expect(listReads()).toBe(1);
  });

  it("does not read a chart, which the check knows", async () => {
    await postJson("/links/resolve", {
      input: "https://www.imdb.com/chart/top/",
    });
    await background.settle();

    expect(imdb.requests).toEqual([]);
  });

  it("reads again a list that its owner made public after a refusal", async () => {
    imdb.lists.set("ls123456789", "private");
    expect(await (await resolve()).json()).toMatchObject({
      ok: false,
      reason: "private",
    });
    await background.settle();

    imdb.lists.set("ls123456789", [TITLE]);
    expect(await (await resolve()).json()).toMatchObject({ ok: true });

    expect(await (await preview(list)).json()).toMatchObject({
      ok: true,
      titleCount: 1,
    });
  });

  it("still previews when the read during the check fails", async () => {
    imdb.lists.set("ls123456789", [TITLE]);
    imdb.fail("ListPage");
    expect(await (await resolve()).json()).toMatchObject({ ok: true });
    await background.settle();
    imdb.failures.clear();

    expect(await (await preview(list)).json()).toMatchObject({
      ok: true,
      titleCount: 1,
    });
  });
});

describe("POST /lists/preview/titles", () => {
  function titles(body: Record<string, unknown>) {
    return app.request("/lists/preview/titles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sortOption: "added_at-asc",
        provider: "trakt",
        sourceRef: "users/someone/watchlist",
        ...body,
      }),
    });
  }

  it("answers one page of the asked Catalog, through the Connection of a private Account", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt", { accessToken: "token-of-account" });

    const res = await titles({
      accountKey: account.id,
      sourceRef: "me/history",
      catalog: { type: "movie", preset: null },
      offset: 0,
    });

    expect(await res.json()).toEqual({
      ok: true,
      total: 1,
      titles: [expect.objectContaining({ id: TITLE.id, name: TITLE.name })],
    });
    expect(trakt.requests.map(({ path, token }) => ({ path, token }))).toEqual(
      expect.arrayContaining([
        { path: "/users/me/watched/movies", token: "token-of-account" },
        { path: "/users/me/watched/shows", token: "token-of-account" },
      ]),
    );
    expect(trakt.requests).toHaveLength(2);
  });

  it("refuses an unknown Catalog or a negative offset", async () => {
    const badType = await titles({
      catalog: { type: "anime", preset: null },
      offset: 0,
    });
    const badPreset = await titles({
      catalog: { type: "movie", preset: "longest" },
      offset: 0,
    });
    const badOffset = await titles({
      catalog: { type: "movie", preset: null },
      offset: -1,
    });

    expect(badType.status).toBe(400);
    expect(badPreset.status).toBe(400);
    expect(badOffset.status).toBe(400);
    expect(trakt.requests).toEqual([]);
  });
});
