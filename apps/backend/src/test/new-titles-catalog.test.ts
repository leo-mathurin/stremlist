import { addonCatalogEntries } from "@stremlist/shared/manifest-catalogs";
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
import { forgetAccountContextCache } from "../services/account-context";
import { historyKey } from "../services/title-history";
import {
  LIST_IDS,
  movie,
  seedLegacyAccount,
  seedList,
} from "./helpers/account.fixture.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import { sourceCacheKeys } from "./helpers/config-api.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db } from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { r2Unreadable } from "./helpers/r2.test-utils.js";
import {
  accountId,
  DAY_MS,
  detectionRows,
  ids,
  newTitles,
  newTitlesHandlers,
  resetNewTitlesTest,
  restoreNewTitlesTest,
  seedHistory,
  seedImdbList,
  seedNewTitlesAccount,
  serveCutSmartList,
  series,
  setAccountId,
  sourceList,
  summary,
  sync,
  syncRows,
  testDay,
} from "./helpers/new-titles.js";
import { metasBody, readJson, stremioManifest } from "./helpers/json.js";

const server = useMswServer();
const background = useBackgroundTasks();

beforeEach(() => {
  resetNewTitlesTest();
  server.use(...newTitlesHandlers());
});
afterEach(() => {
  restoreNewTitlesTest();
});

describe("New titles catalog", () => {
  it("inherits a mixed list's mode when New titles has no settings", async () => {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      source_ref: "ur1",
      display_mode: "mixed",
    });
    const source = sourceList("imdb", []);
    await sync(LIST_IDS[0]);
    source.metas = [movie("tt0000001"), series("tt0000002")];
    await sync(LIST_IDS[0]);
    const res = await app.request(
      `/${accountId}/catalog/mixed/new-titles-mixed.json`,
    );
    expect(ids((await readJson(res, metasBody)).metas)).toEqual([
      "tt0000001",
      "tt0000002",
    ]);
  });

  async function seedImdbAndTraktLists(traktTitle: string) {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      source_ref: "ur1",
      catalog_title: "IMDb picks",
    });
    seedList(accountId, {
      id: LIST_IDS[1],
      provider: "trakt",
      source_ref: "users/leo/watchlist",
      catalog_title: traktTitle,
    });
    const imdb = sourceList("imdb", [movie("tt0000001")]);
    const trakt = sourceList("trakt", [movie("tt0000001")]);
    await sync(LIST_IDS[0]);
    await sync(LIST_IDS[1]);
    return { imdb, trakt };
  }

  it("shows each Title once, with its earliest detection, newest first", async () => {
    const { imdb, trakt } = await seedImdbAndTraktLists("2");

    vi.setSystemTime(Date.now() + DAY_MS);
    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[0]);

    vi.setSystemTime(Date.now() + DAY_MS);
    trakt.metas = [movie("tt0000001"), movie("tt0000002"), movie("tt0000003")];
    await sync(LIST_IDS[1]);

    const metas = await newTitles();
    expect(ids(metas)).toEqual(["tt0000003", "tt0000002"]);
    expect(metas[0].description).toBe(
      `Detected by Stremlist on ${testDay(2)} in your Trakt watchlist.`,
    );
    expect(metas[1].description).toBe(
      `Detected by Stremlist on ${testDay(1)} in IMDb picks.`,
    );
    expect((await summary()).summary?.detected).toBe(2);
  });

  it("keeps the earliest date when the List that detected it first drops it", async () => {
    const { imdb, trakt } = await seedImdbAndTraktLists("Trakt picks");

    vi.setSystemTime(Date.now() + DAY_MS);
    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[0]);
    vi.setSystemTime(Date.now() + 2 * DAY_MS);
    trakt.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[1]);
    imdb.metas = [movie("tt0000001")];
    await sync(LIST_IDS[0]);

    const metas = await newTitles();
    expect(ids(metas)).toEqual(["tt0000002"]);
    expect(metas[0].description).toBe(
      `Detected by Stremlist on ${testDay(1)} in IMDb picks.`,
    );

    trakt.metas = [movie("tt0000001")];
    await sync(LIST_IDS[1]);
    expect(await newTitles()).toEqual([]);
  });

  it("serves each type in its own catalog and pages with skip", async () => {
    seedImdbList();
    const source = sourceList("imdb", []);
    await sync(LIST_IDS[0]);
    source.metas = [
      movie("tt0000001"),
      series("tt0000002"),
      movie("tt0000003"),
    ];
    await sync(LIST_IDS[0]);

    expect(ids(await newTitles("movie"))).toEqual(["tt0000001", "tt0000003"]);
    expect(ids(await newTitles("series"))).toEqual(["tt0000002"]);
    const res = await app.request(
      `/${accountId}/catalog/movie/new-titles-movie/skip=1.json`,
    );
    expect(ids((await readJson(res, metasBody)).metas)).toEqual(["tt0000003"]);
    const discover = await app.request(
      `/${accountId}/catalog/movie/new-titles-movie/genre=All&skip=1.json`,
    );
    expect(ids((await readJson(discover, metasBody)).metas)).toEqual([
      "tt0000003",
    ]);
  });

  it("is empty when the Account has not turned it on", async () => {
    seedImdbList(false);
    const source = sourceList("imdb", [movie("tt0000001")]);
    await sync(LIST_IDS[0]);
    await background.settle();
    source.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[0]);

    expect(detectionRows().some((row) => row.detected_at !== null)).toBe(true);
    expect(await newTitles()).toEqual([]);
  });

  it("never shows Connection lists through a Legacy alias", async () => {
    const legacy = seedLegacyAccount("ur7654321", { new_titles_catalog: true });
    setAccountId(legacy.id);
    seedList(accountId, { id: LIST_IDS[0], source_ref: "ur7654321" });
    seedList(accountId, {
      id: LIST_IDS[1],
      provider: "trakt",
      source_ref: "me/history",
    });
    seedHistory("imdb", "ur7654321", "tt0000001");
    seedHistory("trakt", "me/history", "tt0000002");
    cache.seed(LIST_IDS[0], [movie("tt0000001")]);
    cache.seed(LIST_IDS[1], [movie("tt0000002")]);

    expect(ids(await newTitles("movie", "ur7654321"))).toEqual(["tt0000001"]);
  });

  it("skips a Title until a cached Catalog has its metadata", async () => {
    seedImdbList();
    const source = sourceList("imdb", [movie("tt0000001")]);
    await sync(LIST_IDS[0]);
    source.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[0]);
    cache.reset();

    expect(await newTitles()).toEqual([]);
  });

  it("returns a server error when its only source's Connection cannot be read", async () => {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      provider: "trakt",
      source_ref: "me/watchlist",
    });
    db.tableErrors.set("connections", "ECONNRESET");
    const res = await app.request(
      `/${accountId}/catalog/movie/new-titles-movie.json`,
    );

    expect(res.status).toBe(500);
  });

  it("still shows the other Lists while one history cannot be read", async () => {
    const { imdb, trakt } = await seedImdbAndTraktLists("Trakt picks");
    vi.setSystemTime(Date.now() + DAY_MS);
    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    trakt.metas = [movie("tt0000001"), movie("tt0000003")];
    await sync(LIST_IDS[0]);
    await sync(LIST_IDS[1]);

    r2Unreadable.add(
      historyKey(accountId, {
        provider: "trakt",
        sourceRef: "users/leo/watchlist",
      }),
    );
    expect(ids(await newTitles())).toEqual(["tt0000002"]);
    expect((await summary()).summary).toBeNull();
  });
});

describe("merged Lists", () => {
  const TRAKT_WATCHLIST = {
    provider: "trakt",
    sourceRef: "users/leo/watchlist",
  };

  async function seedMergedList(
    catalogTitle = "Merged picks",
    traktRef = TRAKT_WATCHLIST.sourceRef,
  ) {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      source_ref: "ur1",
      catalog_title: catalogTitle,
      merged_sources: [{ provider: "trakt", source_ref: traktRef }],
    });
    const imdb = sourceList("imdb", [movie("tt0000001")]);
    const trakt = sourceList("trakt", [movie("tt0000005")], traktRef);
    await sync(LIST_IDS[0]);
    return { imdb, trakt };
  }

  it("count a Title that two of their Source lists add as one new title", async () => {
    const { imdb, trakt } = await seedMergedList();
    expect(await newTitles()).toEqual([]);
    expect(syncRows()).toHaveLength(2);

    vi.setSystemTime(Date.now() + DAY_MS);
    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[0]);
    vi.setSystemTime(Date.now() + DAY_MS);
    trakt.metas = [movie("tt0000005"), movie("tt0000002")];
    await sync(LIST_IDS[0]);

    const metas = await newTitles();
    expect(ids(metas)).toEqual(["tt0000002"]);
    expect(metas[0].description).toBe(
      `Detected by Stremlist on ${testDay(1)} in Merged picks.`,
    );
    expect((await summary()).summary).toMatchObject({
      detected: 1,
      waitingLists: 0,
    });
  });

  it("name the Source list that detected the Title when the List has a default title", async () => {
    const { trakt } = await seedMergedList("1");

    vi.setSystemTime(Date.now() + DAY_MS);
    trakt.metas = [movie("tt0000005"), movie("tt0000003")];
    await sync(LIST_IDS[0]);

    const metas = await newTitles();
    expect(ids(metas)).toEqual(["tt0000003"]);
    expect(metas[0].description).toBe(
      `Detected by Stremlist on ${testDay(1)} in your Trakt watchlist.`,
    );
  });

  it("compare their other Source lists while one of them cannot be read", async () => {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      source_ref: "ur1",
      catalog_title: "Merged picks",
      merged_sources: [
        { provider: "trakt", source_ref: TRAKT_WATCHLIST.sourceRef },
      ],
    });
    const imdb = sourceList("imdb", [movie("tt0000001")]);
    const trakt = sourceList("trakt", [movie("tt0000005")]);
    trakt.down = true;
    await sync(LIST_IDS[0]);

    expect((await summary()).summary).toMatchObject({ waitingLists: 1 });
    expect(syncRows()).toMatchObject([{ provider: "imdb", source_ref: "ur1" }]);

    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    await sync(LIST_IDS[0]);
    expect(ids(await newTitles())).toEqual(["tt0000002"]);

    trakt.down = false;
    trakt.metas = [movie("tt0000005"), movie("tt0000006")];
    await sync(LIST_IDS[0]);
    expect(ids(await newTitles())).toEqual(["tt0000002"]);
    expect((await summary()).summary).toMatchObject({
      detected: 1,
      waitingLists: 0,
    });
    expect(detectionRows().every((row) => row.removed_at === null)).toBe(true);
  });

  it("do not compare a Source list whose read is cut short", async () => {
    const { imdb } = await seedMergedList("Merged picks", "smart-lists/picks");

    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    serveCutSmartList("smart-lists/picks", [movie("tt0000007")]);
    await sync(LIST_IDS[0]);

    expect(ids(await newTitles())).toEqual(["tt0000002"]);
    expect(detectionRows().every((row) => row.removed_at === null)).toBe(true);
    expect(detectionRows().some((row) => row.imdb_id === "tt0000007")).toBe(
      false,
    );
  });

  it("start a Baseline for a Source list merged in later", async () => {
    seedImdbList();
    const imdb = sourceList("imdb", [movie("tt0000001")]);
    const trakt = sourceList("trakt", [movie("tt0000005"), movie("tt0000006")]);
    await sync(LIST_IDS[0]);

    db.getTable("lists")[0].merged_sources = [
      { provider: "trakt", source_ref: TRAKT_WATCHLIST.sourceRef },
    ];
    await sync(LIST_IDS[0]);
    expect(await newTitles()).toEqual([]);

    imdb.metas = [movie("tt0000001"), movie("tt0000002")];
    trakt.metas = [movie("tt0000005"), movie("tt0000006"), movie("tt0000003")];
    await sync(LIST_IDS[0]);
    expect(ids(await newTitles()).sort()).toEqual(["tt0000002", "tt0000003"]);
  });

  it("are hidden from a Legacy alias when one Source list needs a Connection", async () => {
    const legacy = seedLegacyAccount("ur7654321", { new_titles_catalog: true });
    setAccountId(legacy.id);
    const merged = {
      id: LIST_IDS[0],
      provider: "imdb" as const,
      sourceRef: "ur7654321",
      mergedSources: [{ provider: "trakt" as const, sourceRef: "me/history" }],
    };
    seedList(accountId, {
      id: merged.id,
      source_ref: merged.sourceRef,
      merged_sources: [{ provider: "trakt", source_ref: "me/history" }],
    });
    seedList(accountId, { id: LIST_IDS[1], source_ref: "ls1", position: 1 });
    seedHistory("imdb", "ur7654321", "tt0000001");
    seedHistory("trakt", "me/history", "tt0000002");
    seedHistory("imdb", "ls1", "tt0000003");
    const [imdbCache, traktCache] = sourceCacheKeys(merged.id, [
      merged,
      ...merged.mergedSources,
    ]);
    cache.seed(imdbCache, [movie("tt0000001")]);
    cache.seed(traktCache, [movie("tt0000002")]);
    cache.seed(LIST_IDS[1], [movie("tt0000003")]);

    expect(ids(await newTitles("movie", "ur7654321"))).toEqual(["tt0000003"]);
  });

  it("are never compared by a Catalog preview", async () => {
    seedNewTitlesAccount();
    sourceList("imdb", [movie("tt0000001")]);
    sourceList("trakt", [movie("tt0000005")]);

    const res = await app.request("/lists/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountKey: accountId,
        provider: "imdb",
        sourceRef: "ur1",
        mergedSources: [TRAKT_WATCHLIST],
        sortOption: "title-asc",
      }),
    });

    expect(res.status).toBe(200);
    expect(syncRows()).toEqual([]);
    expect(detectionRows()).toEqual([]);
  });
});

describe("manifest", () => {
  async function catalogIds(key: string) {
    const res = await app.request(`/${key}/manifest.json`);
    return (await readJson(res, stremioManifest)).catalogs.map((c) => c.id);
  }

  it("offers the New titles catalogs first, for the types the Lists show", async () => {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      source_ref: "ur1",
      display_mode: "movie",
    });

    expect(await catalogIds(accountId)).toEqual([
      "new-titles-movie",
      `wl-${LIST_IDS[0]}-movie`,
    ]);
  });

  it("serves the Catalogs that the configure page counts for a reinstall", async () => {
    seedNewTitlesAccount();
    seedList(accountId, {
      id: LIST_IDS[0],
      source_ref: "ur1",
      catalog_title: "Merged",
      display_mode: "series",
      merged_sources: [{ provider: "imdb", source_ref: "ls1" }],
    });
    const res = await app.request(`/${accountId}/manifest.json`);
    const { catalogs } = await readJson(res, stremioManifest);
    const lists = [
      {
        id: LIST_IDS[0],
        provider: "imdb",
        sourceRef: "ur1",
        mergedSources: [{ provider: "imdb", sourceRef: "ls1" }],
        catalogTitle: "Merged",
        displayMode: "series",
      },
    ] as const;

    expect(catalogs.map(({ name, type }) => ({ name, type }))).toEqual(
      addonCatalogEntries([...lists], { newTitles: true }).map(
        ({ name, type }) => ({ name, type }),
      ),
    );
    expect(catalogs.map((catalog) => catalog.id)).toEqual([
      "new-titles-series",
      `wl-${LIST_IDS[0]}-series`,
    ]);
  });

  it("leaves them out while the setting is off", async () => {
    seedImdbList(false);

    expect(await catalogIds(accountId)).toEqual([
      `wl-${LIST_IDS[0]}-movie`,
      `wl-${LIST_IDS[0]}-series`,
    ]);
  });

  it("ignores Up Next nextEpisodeRuntimeMinutes when filtering New titles by maxRuntime", async () => {
    seedNewTitlesAccount();
    db.getTable("accounts")[0].new_titles_settings = {
      catalogTitle: "Stremlist New titles",
      sortOption: "detected_at-desc",
      displayMode: "series",
      position: 0,
      catalogSettings: { maxRuntime: 50 },
    };
    seedList(accountId, {
      id: LIST_IDS[0],
      provider: "imdb",
      source_ref: "ur1",
      display_mode: "series",
    });
    cache.seed(LIST_IDS[0], [
      {
        ...series("tt0000010"),
        name: "Typical 42m",
        runtime: "42m",
        nextEpisodeRuntimeMinutes: 75,
      },
    ]);
    seedHistory("imdb", "ur1", "tt0000010");

    const metas = await newTitles("series");
    expect(ids(metas)).toEqual(["tt0000010"]);
  });

  it("hides a movie that is only in cinemas when New titles waits for the digital release", async () => {
    vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
    vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
    server.use(
      http.get("https://api.themoviedb.org/3/movie/:id/release_dates", () =>
        HttpResponse.json({ id: 1, results: [] }),
      ),
    );
    seedImdbList();
    const inCinemas = movie("tt9200001", {
      released: new Date(Date.now() - 10 * DAY_MS).toISOString(),
    });
    cache.seed(LIST_IDS[0], [inCinemas]);
    seedHistory("imdb", "ur1", inCinemas.id);
    expect(ids(await newTitles())).toEqual([inCinemas.id]);

    db.getTable("accounts")[0].new_titles_settings = {
      catalogTitle: "Stremlist New titles",
      sortOption: "detected_at-desc",
      displayMode: "split",
      position: 0,
      catalogSettings: { hideUnreleased: "digital" },
    };
    forgetAccountContextCache();
    expect(await newTitles()).toEqual([]);
  });
});
