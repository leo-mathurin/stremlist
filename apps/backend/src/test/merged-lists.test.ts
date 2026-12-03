import type { TitleType } from "@stremlist/shared/constants";
import type { Tables } from "@stremlist/shared/database";
import type { ListSource } from "@stremlist/shared/list-merge";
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
  LIST_IDS,
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "./helpers/account.fixture.js";
import { sourceCacheKeys } from "./helpers/config-api.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import { cinemetaWithoutTitles, FakeImdb } from "./helpers/imdb.test-utils.js";
import { FakeJustWatch } from "./helpers/justwatch.test-utils.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db, resetRpc } from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { resetR2 } from "./helpers/r2.test-utils.js";
import { FakeTrakt, useTraktApp } from "./helpers/trakt.test-utils.js";
import {
  accountIdBody,
  configBody,
  errorBody,
  metaBody,
  metasBody,
  mustString,
  readJson,
  stremioManifest,
} from "./helpers/json.js";

const server = useMswServer();
useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();
const justwatch = new FakeJustWatch();

const [LIST_1] = LIST_IDS;
const TRAKT_WATCHLIST: ListSource = {
  provider: "trakt",
  sourceRef: "users/sean/watchlist",
};
const JUSTWATCH_LIST: ListSource = {
  provider: "justwatch",
  sourceRef: "tl-us-1",
};
const TRAKT_LIST: ListSource = {
  provider: "trakt",
  sourceRef: "users/sean/lists/picks",
};

let accountId = "";

interface Entry {
  id: string;
  type: TitleType;
  addedAt?: string;
}

function entry(id: string, addedAt?: string, type: TitleType = "movie") {
  imdb.titles.set(id, movie(id, { type, name: `Title ${id}` }));
  const value: Entry = { id, type, ...(addedAt ? { addedAt } : {}) };
  return value;
}

function traktPath(sourceRef: string) {
  const path = `/${sourceRef.replace(/^me\//, "users/me/")}`;
  return path.includes("/lists/") ? `${path}/items` : path;
}

function traktSources(sources: Record<string, Entry[] | number>) {
  for (const [sourceRef, value] of Object.entries(sources)) {
    if (typeof value === "number") {
      trakt.fail(traktPath(sourceRef), value);
      continue;
    }
    trakt.paths.set(
      traktPath(sourceRef),
      value.map(({ id, type, addedAt }) => {
        const media = { title: `Title ${id}`, ids: { imdb: id } };
        return {
          ...(type === "series"
            ? { type: "show", show: media }
            : { type: "movie", movie: media }),
          listed_at: addedAt ?? null,
        };
      }),
    );
  }
}

function justwatchSources(sources: Record<string, Entry[]>) {
  justwatch.reset();
  for (const [id, entries] of Object.entries(sources)) {
    justwatch.serveList(id, {
      type: "USER_LIST",
      name: "Picks",
      titles: entries.map(({ id: imdbId, type }) => ({
        id: `tm${imdbId.slice(2)}`,
        objectType: type === "series" ? "SHOW" : "MOVIE",
        title: `Title ${imdbId}`,
        originalReleaseYear: 2000,
        imdbId,
        tmdbId: imdbId.slice(2),
      })),
    });
  }
}

function seedMergedList(
  overrides: Partial<Tables<"lists">> & { merged?: ListSource[] } = {},
) {
  const { merged = [TRAKT_LIST], ...rest } = overrides;
  seedList(accountId, {
    id: LIST_1,
    provider: TRAKT_WATCHLIST.provider,
    source_ref: TRAKT_WATCHLIST.sourceRef,
    merged_sources: merged.map((source) => ({
      provider: source.provider,
      source_ref: source.sourceRef,
    })),
    ...rest,
  });
  return sourceCacheKeys(LIST_1, [TRAKT_WATCHLIST, ...merged]);
}

async function catalog(
  key = accountId,
  type = "movie",
  listId: string = LIST_1,
) {
  const res = await app.request(
    `/${key}/catalog/${type}/wl-${listId}-${type}.json`,
  );
  return {
    status: res.status,
    body: await readJson(res, metasBody),
  };
}

function postConfig(lists: unknown[], key = accountId) {
  return app.request(`/${key}/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lists }),
  });
}

function listBody(
  first: ListSource,
  mergedSources?: ListSource[],
  overrides: Record<string, unknown> = {},
) {
  return {
    ...first,
    sortOption: "title-asc",
    displayMode: "split",
    ...(mergedSources ? { mergedSources } : {}),
    ...overrides,
  };
}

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
  imdb.reset();
  trakt.reset();
  server.use(
    imdb.handler,
    trakt.handler,
    justwatch.handler,
    cinemetaWithoutTitles,
    http.post("https://auth.trakt.tv/oauth/revoke", () =>
      HttpResponse.json({}),
    ),
  );
  justwatchSources({});
  accountId = seedAccount().id;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("merged Catalog", () => {
  it("shows each Title once and sorts the Source lists together by date added", async () => {
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: [
        entry("tt1", "2020-01-01T00:00:00Z"),
        entry("tt2", "2024-01-01T00:00:00Z"),
      ],
      [TRAKT_LIST.sourceRef]: [
        entry("tt3", "2022-01-01T00:00:00Z"),
        entry("tt1", "2025-01-01T00:00:00Z"),
      ],
    });
    seedMergedList({ sort_option: "added_at-desc" });

    const { status, body } = await catalog();

    expect(status).toBe(200);
    expect(body.metas.map((meta) => meta.id)).toEqual(["tt2", "tt3", "tt1"]);
    expect(body.metas.some((meta) => "addedAt" in meta)).toBe(false);
  });

  it("caches each Source list on its own key", async () => {
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: [entry("tt1")],
      [TRAKT_LIST.sourceRef]: [entry("tt2")],
    });
    const keys = seedMergedList();

    await catalog();

    expect(cache.get(keys[0])?.data.metas.map((m) => m.id)).toEqual(["tt1"]);
    expect(cache.get(keys[1])?.data.metas.map((m) => m.id)).toEqual(["tt2"]);
    expect(cache.get(LIST_1)).toBeNull();
  });

  it("follows the List's order when a Source list has no dates", async () => {
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: [
        entry("tt1", "2025-01-01T00:00:00Z"),
        entry("tt2", "2026-01-01T00:00:00Z"),
      ],
    });
    justwatchSources({
      [JUSTWATCH_LIST.sourceRef]: [entry("tt3"), entry("tt2"), entry("tt0")],
    });
    seedMergedList({ merged: [JUSTWATCH_LIST], sort_option: "rating-desc" });

    const { body } = await catalog();

    expect(body.metas.map((meta) => meta.id)).toEqual([
      "tt1",
      "tt2",
      "tt3",
      "tt0",
    ]);
  });

  it("still shows the other Source lists when one cannot be read", async () => {
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: 401,
      [TRAKT_LIST.sourceRef]: [entry("tt2")],
    });
    seedMergedList();

    const { status, body } = await catalog();

    expect(status).toBe(200);
    expect(body.metas.map((meta) => meta.id)).toEqual(["tt2"]);
  });

  it("explains the first problem when no Source list can be read", async () => {
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: 401,
      [TRAKT_LIST.sourceRef]: 404,
    });
    seedMergedList();

    const { status, body } = await catalog();

    expect(status).toBe(200);
    expect(body.metas).toHaveLength(1);
    expect(body.metas[0].id).toBe("stremlist:unavailable:private");
    expect(body.metas[0].name).toContain("This Trakt watchlist is private");
  });

  it("never answers a merged List with a Connection Source list through a Legacy alias", async () => {
    accountId = seedLegacyAccount("ur12345678").id;
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: [entry("tt1")],
      "me/history": [entry("tt2")],
    });
    seedMergedList({
      merged: [{ provider: "trakt", sourceRef: "me/history" }],
    });

    const { body } = await catalog("ur12345678");
    expect(body.metas).toEqual([]);
    expect(trakt.requests).toEqual([]);

    const manifest = await app.request("/ur12345678/manifest.json");
    const json = await readJson(manifest, stremioManifest);
    expect(json.catalogs).toEqual([]);
  });

  it("finds a Title of a merged List for the meta route, from the cache only", async () => {
    const [, second] = seedMergedList();
    cache.seed(second, [
      { ...movie("tt9"), addedAt: "2020-01-01T00:00:00.000Z" },
    ]);

    const res = await app.request(`/${accountId}/meta/movie/tt9.json`);
    const json = await readJson(res, metaBody);

    expect(json.meta?.id).toBe("tt9");
    expect(json.meta && "addedAt" in json.meta).toBe(false);
  });

  it("keeps the Simkl link back of every cached copy on the detail page", async () => {
    const [first, simkl] = seedMergedList({
      merged: [{ provider: "simkl", sourceRef: "me/plantowatch" }],
    });
    seedConnection(accountId, "simkl");
    cache.seed(first, [movie("tt9", { description: "A plot." })]);
    cache.seed(simkl, [
      movie("tt9", {
        description: "A plot.\n\nMore on Simkl: https://simkl.com/movies/9/x",
      }),
    ]);

    const res = await app.request(`/${accountId}/meta/movie/tt9.json`);
    const json = await readJson(res, metaBody);

    expect(json.meta?.description).toBe(
      "A plot.\n\nMore on Simkl: https://simkl.com/movies/9/x",
    );
  });

  it("reports a database failure when no source can be served, even if the first has an information card", async () => {
    seedMergedList({
      merged: [{ provider: "mdblist", sourceRef: "me/watchlist" }],
    });
    vi.stubEnv("DISABLED_PROVIDERS", "trakt");
    db.tableErrors.set("connections", "ECONNRESET");

    const { status, body } = await catalog();

    expect(status).toBe(500);
    expect(body.metas).toEqual([]);
  });

  it("counts a merged List as failed on refresh when one Source list fails", async () => {
    db.getTable("accounts")[0].last_fetched_at = new Date(0).toISOString();
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: [entry("tt1")],
      [TRAKT_LIST.sourceRef]: 503,
    });
    seedMergedList();

    const res = await app.request(`/${accountId}/refresh`, { method: "POST" });
    expect(await res.json()).toMatchObject({ refreshed: 0, failed: 1 });
  });

  it("drops the cache of a Connection Source list on disconnect", async () => {
    seedConnection(accountId, "trakt");
    const [publicKey, privateKey] = seedMergedList({
      merged: [{ provider: "trakt", sourceRef: "me/history" }],
    });
    cache.seed(publicKey, [movie("tt1")]);
    cache.seed(privateKey, [movie("tt2")]);

    await app.request(`/${accountId}/connections/trakt`, { method: "DELETE" });

    expect(cache.get(publicKey)).not.toBeNull();
    expect(cache.get(privateKey)).toBeNull();
  });
});

describe("saving merged Lists", () => {
  beforeEach(() => {
    traktSources({
      [TRAKT_WATCHLIST.sourceRef]: 404,
      [TRAKT_LIST.sourceRef]: 404,
    });
  });

  it("saves the merged Source lists and returns them", async () => {
    const res = await postConfig([
      listBody(TRAKT_WATCHLIST, [
        TRAKT_LIST,
        { ...JUSTWATCH_LIST, label: "Family picks" },
      ]),
    ]);
    expect(res.status).toBe(200);

    const config = await app.request(`/${accountId}/config`);
    const json = await readJson(config, configBody);
    expect(json.lists[0].mergedSources).toEqual([
      TRAKT_LIST,
      { ...JUSTWATCH_LIST, label: "Family picks" },
    ]);
    expect(db.getTable("lists")[0].merged_sources).toEqual([
      { provider: "trakt", source_ref: TRAKT_LIST.sourceRef },
      {
        provider: "justwatch",
        source_ref: JUSTWATCH_LIST.sourceRef,
        label: "Family picks",
      },
    ]);
  });

  it("keeps the saved merged Source lists when a client omits them", async () => {
    seedMergedList();

    const res = await postConfig([
      { ...listBody(TRAKT_WATCHLIST), id: LIST_1, sortOption: "year-desc" },
    ]);

    expect(res.status).toBe(200);
    const [row] = db.getTable("lists");
    expect(row.sort_option).toBe("year-desc");
    expect(row.merged_sources).toEqual([
      { provider: "trakt", source_ref: TRAKT_LIST.sourceRef },
    ]);
  });

  it("refuses a save that keeps merged Source lists another save changed", async () => {
    seedMergedList();
    const concurrent = [
      { provider: "trakt", source_ref: TRAKT_LIST.sourceRef },
      { provider: "justwatch", source_ref: JUSTWATCH_LIST.sourceRef },
    ];
    server.use(
      http.post(
        new URL("/rest/v1/rpc/replace_account_config", process.env.SUPABASE_URL)
          .href,
        () => {
          db.getTable("lists")[0].merged_sources = concurrent;
        },
        { once: true },
      ),
    );

    const res = await postConfig([
      { ...listBody(TRAKT_WATCHLIST), id: LIST_1, sortOption: "year-desc" },
    ]);

    expect(res.status).toBe(409);
    expect((await readJson(res, errorBody)).error).toBe(
      "Your lists changed in another window. Reload the page and try again.",
    );
    const [row] = db.getTable("lists");
    expect(row.merged_sources).toEqual(concurrent);
    expect(row.sort_option).toBe("added_at-asc");
  });

  it("keeps the label of a merged Source list that moved to the first place", async () => {
    const res = await postConfig([
      listBody({ ...JUSTWATCH_LIST, label: "Family picks" }, [TRAKT_LIST], {
        sourceLabel: "Family picks",
      }),
    ]);
    expect(res.status).toBe(200);
    expect(db.getTable("lists")[0].source_label).toBe("Family picks");

    const config = await app.request(`/${accountId}/config`);
    const json = await readJson(config, configBody);
    expect(json.lists[0].sourceLabel).toBe("Family picks");

    const listId = mustString(db.getTable("lists")[0].id, "the List ID");
    const kept = await postConfig([
      { ...listBody(JUSTWATCH_LIST, [TRAKT_LIST]), id: listId },
    ]);
    expect(kept.status).toBe(200);
    expect(db.getTable("lists")[0].source_label).toBe("Family picks");
    const changed = await postConfig([
      { ...listBody(TRAKT_LIST, [JUSTWATCH_LIST]), id: listId },
    ]);
    expect(changed.status).toBe(200);
    expect(db.getTable("lists")[0].source_label).toBeNull();
  });

  it("deletes the caches that splitting a merged List leaves unused", async () => {
    const keys = seedMergedList();
    for (const key of keys) cache.seed(key, [movie("tt1")]);

    const res = await postConfig([
      { ...listBody(TRAKT_WATCHLIST, []), id: LIST_1 },
      listBody(TRAKT_LIST),
    ]);

    expect(res.status).toBe(200);
    expect(keys.map((key) => cache.get(key))).toEqual([null, null]);
  });

  it.each([
    {
      name: "a Source list in two Lists",
      lists: [listBody(TRAKT_WATCHLIST, [TRAKT_LIST]), listBody(TRAKT_LIST)],
      error: "Each list can only be added once.",
    },
    {
      name: "too many Source lists in one List",
      lists: [
        listBody(
          TRAKT_WATCHLIST,
          Array.from({ length: 5 }, (_, i) => ({
            provider: "trakt",
            sourceRef: `users/sean/lists/l${i}`,
          })),
        ),
      ],
      error: "A catalog can merge at most 5 lists.",
    },
    {
      name: "a display mode without a single-type Source list",
      lists: [
        listBody(
          TRAKT_WATCHLIST,
          [{ provider: "imdb", sourceRef: "imdb:top-rated-tv" }],
          { displayMode: "movie" },
        ),
      ],
      error:
        "Top 250 TV Shows has only TV shows, so this list cannot show only movies.",
    },
    {
      name: "a date sort with a Source list without dates",
      lists: [
        listBody(TRAKT_WATCHLIST, [JUSTWATCH_LIST], {
          sortOption: "added_at-desc",
        }),
      ],
      error:
        "The JustWatch list does not give the date when each title was added, so this list cannot sort by date added.",
    },
    {
      name: "a Connection Source list without a Connection",
      lists: [
        listBody(TRAKT_WATCHLIST, [
          { provider: "trakt", sourceRef: "me/history" },
        ]),
      ],
      error: "Connect your Trakt account first.",
    },
    {
      name: "more than 50 Source lists in the Account",
      lists: Array.from({ length: 11 }, (_, list) =>
        listBody(
          { provider: "trakt", sourceRef: `users/u${list}/watchlist` },
          Array.from({ length: 4 }, (_, i) => ({
            provider: "trakt",
            sourceRef: `users/u${list}/lists/l${i}`,
          })),
        ),
      ),
      error: "You can have at most 50 lists in total, merged lists included.",
    },
  ])("refuses $name", async ({ lists, error }) => {
    const res = await postConfig(lists);

    expect(res.status).toBe(400);
    expect((await readJson(res, errorBody)).error).toBe(error);
    expect(db.getTable("lists")).toEqual([]);
  });

  it("accepts a Connection Source list once the Provider is connected", async () => {
    seedConnection(accountId, "trakt");
    trakt.fail("/users/me/watched/movies", 404);
    trakt.fail("/users/me/watched/shows", 404);

    const res = await postConfig([
      listBody(
        TRAKT_WATCHLIST,
        [{ provider: "trakt", sourceRef: "me/history" }],
        {
          sortOption: "added_at-desc",
        },
      ),
    ]);

    expect(res.status).toBe(200);
  });

  it("refuses a Connection Source list through a Legacy alias", async () => {
    accountId = seedLegacyAccount("ur12345678").id;

    const res = await postConfig(
      [
        listBody(TRAKT_WATCHLIST, [
          { provider: "trakt", sourceRef: "me/history" },
        ]),
      ],
      "ur12345678",
    );

    expect(res.status).toBe(400);
    expect((await readJson(res, errorBody)).error).toBe(
      "Trakt lists need your private Addon URL. Upgrade this install first.",
    );
  });

  it("copies merged Source lists into a private copy", async () => {
    accountId = seedLegacyAccount("ur12345678").id;
    seedMergedList();
    const legacy = await readJson(
      await app.request("/ur12345678/config"),
      configBody,
    );

    const res = await app.request("/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lists: legacy.lists }),
    });
    expect(res.status).toBe(200);
    const { accountId: copyId } = await readJson(res, accountIdBody);

    const copy = db
      .getTable("lists")
      .filter((row) => row.account_id === copyId);
    expect(copy.map((row) => row.merged_sources)).toEqual([
      [{ provider: "trakt", source_ref: TRAKT_LIST.sourceRef }],
    ]);
    expect(copy.map((row) => row.id)).not.toContain(LIST_1);
  });
});
