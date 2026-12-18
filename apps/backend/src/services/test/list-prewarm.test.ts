import type { ConfigList, StremioMeta } from "@stremlist/shared/stremio.types";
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
import {
  LIST_IDS,
  movie,
  seedAccount,
  seedList,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture";
import { onFakeClock } from "../../test/helpers/clock.test-utils";
import { FakeImdb, IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc, rpcCalls } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import * as TitlePosters from "../../titles/title-posters";
import * as TitleTranslations from "../../titles/title-translations";
import * as Lists from "../lists";
import { resetR2 } from "../../test/helpers/r2.test-utils";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { prewarmLists, warmNewTitles } from "../list-prewarm";
import { encryptSecret } from "../../lib/crypto";

const getListCatalog = vi.spyOn(Lists, "getListCatalog");
const findPosters = vi.spyOn(TitlePosters, "findPosters");
const findTranslations = vi.spyOn(TitleTranslations, "findTranslations");

const imdb = new FakeImdb();
const server = useMswServer();
const background = useBackgroundTasks();

const requestPrewarmArgs = z
  .object({
    p_account_id: z.string(),
    p_lease_seconds: z.number(),
    p_lease_token: z.string(),
  })
  .loose();

function prewarmCalls() {
  return rpcCalls
    .filter(({ name }) => name.endsWith("_list_prewarm"))
    .map(({ name, args }) => [name, args] as const);
}

function readListIds() {
  return getListCatalog.mock.calls.map(([list]) => list.id);
}

interface HeldRead {
  arrived: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
}

function holdReads() {
  const reads: HeldRead[] = [];
  let releasedAll = false;
  const read = (index: number) => {
    const held = (reads[index] ??= {
      arrived: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    });
    if (releasedAll) held.release.resolve();
    return held;
  };
  let count = 0;
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const held = read(count);
      count += 1;
      held.arrived.resolve();
      await held.release.promise;
      return imdb.answer(request);
    }),
  );
  return {
    arrived: (index: number) => read(index).arrived.promise,
    finish: (index: number) => {
      read(index).release.resolve();
    },
    finishAll: () => {
      releasedAll = true;
      for (const held of reads) held.release.resolve();
    },
  };
}

const ACCOUNT_ID = "sl_AbCdEfGhIjKlMnOpQrStUv";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function savedList(position: number, overrides: Partial<ConfigList> = {}) {
  const value: ConfigList = {
    id: LIST_IDS[position],
    provider: "imdb",
    sourceRef: `ur1234567${position}`,
    catalogTitle: "Mine",
    sortOption: "added_at-asc",
    displayMode: "split",
    position,
    ...overrides,
  };
  return value;
}

const SAVED_LISTS = [savedList(0)];

function benchList(index: number, merged: number) {
  const ref = (source: number) =>
    `ur9${String(index).padStart(2, "0")}${String(source)}0000`;
  for (let source = 0; source <= merged; source++) {
    imdb.watchlists.set(ref(source), []);
  }
  return savedList(0, {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    sourceRef: ref(0),
    position: index,
    mergedSources: Array.from({ length: merged }, (_, source) => ({
      provider: "imdb" as const,
      sourceRef: ref(source + 1),
    })),
  });
}

function saveLists(lists: ConfigList[]) {
  for (const list of lists) {
    seedList(ACCOUNT_ID, {
      id: list.id,
      provider: list.provider,
      source_ref: list.sourceRef,
      catalog_title: list.catalogTitle,
      sort_option: list.sortOption,
      display_mode: list.displayMode,
      position: list.position,
    });
  }
}

function titles(type: "movie" | "series", count: number) {
  return Array.from({ length: count }, (_, index) =>
    movie(`tt${type === "movie" ? 1 : 2}${String(index).padStart(6, "0")}`, {
      type,
    }),
  );
}

function expectRequest(args: unknown) {
  expect(args).toEqual({
    p_account_id: ACCOUNT_ID,
    p_lease_seconds: 600,
    p_lease_token: expect.stringMatching(UUID) as unknown,
  });
}

describe("prewarmLists", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
    vi.stubEnv("TMDB_API_KEY", "");
    db.reset();
    resetRpc();
    resetR2();
    cache.reset();
    imdb.reset();
    server.use(imdb.handler);
    seedAccount({ id: ACCOUNT_ID });
    saveLists(SAVED_LISTS);
    for (const position of [0, 1, 2]) {
      imdb.watchlists.set(savedList(position).sourceRef, []);
    }
    vi.spyOn(console, "log");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("looks up the TMDB posters of the first page of each shown Catalog", async () => {
    const metas: StremioMeta[] = [
      ...titles("movie", 150),
      ...titles("series", 3),
    ];
    for (const position of [0, 1]) {
      imdb.watchlists.set(savedList(position).sourceRef, metas);
    }
    findPosters.mockClear();

    await prewarmLists(
      ACCOUNT_ID,
      [savedList(0), savedList(1, { displayMode: "movie" })],
      true,
      { posterSource: "tmdb", rpdbApiKey: null },
    );

    const calls = findPosters.mock.calls.map(([source, metas]) => {
      expect(source).toBe("tmdb");
      return metas.map((meta) => meta.type);
    });
    expect(calls.map((types) => `${types[0]}:${types.length}`).sort()).toEqual([
      "movie:12",
      "movie:12",
      "movie:88",
      "movie:88",
      "series:3",
    ]);
    expect(calls.every((types) => new Set(types).size === 1)).toBe(true);

    findPosters.mockClear();
    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true, {
      posterSource: "rpdb",
      rpdbApiKey: "key",
    });
    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true, {
      posterSource: "imdb",
      rpdbApiKey: null,
    });
    expect(findPosters).not.toHaveBeenCalled();
  });

  it("translates all visible titles and warms separate posters for the first page of each type", async () => {
    const movies = titles("movie", 220).map((meta, i) => ({
      ...meta,
      genres: [i % 2 === 0 ? "Drama" : "Comedy"],
    }));
    const series = titles("series", 3).map((meta) => ({
      ...meta,
      genres: ["Drama"],
    }));
    const list = savedList(0, {
      catalogSettings: { genres: ["Drama"] },
      sortOption: "added_at-desc",
    });
    imdb.watchlists.set(list.sourceRef, [...movies, ...series]);
    await prewarmLists(ACCOUNT_ID, [list], true, {
      posterSource: "tvdb",
      metadataLanguage: "fr-FR",
      rpdbApiKey: null,
    });

    const expected = [
      movies.filter((_, i) => i % 2 === 0).reverse(),
      series.reverse(),
    ].map((page) => page.map(({ id }) => id));
    const pages = [
      expected[0].slice(0, 12),
      expected[1],
      expected[0].slice(12, 100),
    ];
    expect(
      findTranslations.mock.calls.map(([, page]) => page.map(({ id }) => id)),
    ).toEqual([...pages, expected[0].slice(100)]);
    expect(
      findPosters.mock.calls.map(([, page]) => page.map(({ id }) => id)),
    ).toEqual(pages);
  });

  it("warms localized TMDB posters and text together only for the selected type", async () => {
    const list = savedList(0, { displayMode: "series" });
    const series = titles("series", 205);
    imdb.watchlists.set(list.sourceRef, [...titles("movie", 20), ...series]);
    vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
    const requested: string[] = [];
    server.use(
      http.get("https://api.themoviedb.org/3/find/:id", ({ params }) => {
        requested.push(String(params.id));
        return HttpResponse.json({
          movie_results: [],
          tv_results: [{ name: "Série", poster_path: "/serie.jpg" }],
        });
      }),
    );
    await onFakeClock(() =>
      prewarmLists(ACCOUNT_ID, [list], true, {
        posterSource: "tmdb",
        metadataLanguage: "fr-FR",
        rpdbApiKey: null,
      }),
    );
    expect(findPosters).not.toHaveBeenCalled();
    expect(findTranslations).toHaveBeenCalledTimes(1);
    expect(requested.sort()).toEqual(series.map(({ id }) => id));
  });

  it.each([true, false])(
    "applies watch history before the first mixed page only for the owner (private %s)",
    async (owner) => {
      const list = savedList(0, {
        displayMode: "mixed",
        catalogSettings: { hideWatched: true },
      });
      useTestEncryptionKey();
      const movies = titles("movie", 100);
      const metas = [...movies, ...titles("series", 1)];
      imdb.watchlists.set(list.sourceRef, metas);
      db.insert("stremio_connections", {
        account_id: ACCOUNT_ID,
        auth_key: encryptSecret("prewarm-owner"),
      });
      let reads = 0;
      server.use(
        http.post("https://api.strem.io/api/datastoreMeta", () => {
          reads++;
          return HttpResponse.json({ result: [[movies[0].id, 1]] });
        }),
        http.post("https://api.strem.io/api/datastoreGet", () =>
          HttpResponse.json({
            result: [
              { _id: movies[0].id, type: "movie", state: { timesWatched: 1 } },
            ],
          }),
        ),
      );
      const settings = { posterSource: "tmdb", rpdbApiKey: null } as const;
      await prewarmLists(ACCOUNT_ID, [list], owner, settings);
      warmNewTitles(list, settings, owner ? ACCOUNT_ID : null)?.(metas);
      await background.settle();
      const expected = (owner ? metas.slice(1) : movies).map((meta) => meta.id);
      expect(
        findPosters.mock.calls.map(([, page]) => page.map((meta) => meta.id)),
      ).toEqual([expected, expected]);
      expect(reads).toBe(owner ? 1 : 0);
    },
  );

  it("warms only newly committed titles of the visible type after a refresh", async () => {
    const list = savedList(0, {
      displayMode: "movie",
      catalogSettings: { genres: ["Drama"] },
    });
    const [existing, added, filtered] = titles("movie", 3);
    const refresh = () =>
      Lists.getListCatalog(list, {
        accountId: ACCOUNT_ID,
        sort: { by: "added_at", order: "asc" },
        allowConnection: true,
        policy: "manual",
        onNewTitles: warmNewTitles(
          list,
          {
            posterSource: "tmdb",
            rpdbApiKey: null,
            metadataLanguage: "fr-FR",
          },
          ACCOUNT_ID,
        ),
      });
    const first = { ...existing, genres: ["Drama"] };
    imdb.watchlists.set(list.sourceRef, [first]);
    await refresh();
    await background.settle();
    expect(findTranslations).not.toHaveBeenCalled();
    imdb.watchlists.set(list.sourceRef, [
      first,
      { ...added, genres: ["Drama"] },
      { ...filtered, genres: ["Comedy"] },
      { ...titles("series", 1)[0], genres: ["Drama"] },
    ]);
    await refresh();
    await refresh();
    await background.settle();
    expect(
      findTranslations.mock.calls.map(([, page]) => page.map((m) => m.id)),
    ).toEqual([[added.id]]);
    expect(findPosters).not.toHaveBeenCalled();
  });

  it("uses the cache-first fetch path for every saved List", async () => {
    await prewarmLists(
      ACCOUNT_ID,
      [...SAVED_LISTS, savedList(1, { sortOption: "year-desc" })],
      true,
    );

    expect(getListCatalog).toHaveBeenCalledTimes(2);
    for (const [index, sort] of [
      { by: "added_at", order: "asc" },
      { by: "year", order: "desc" },
    ].entries()) {
      expect(getListCatalog).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          id: LIST_IDS[index],
          sourceRef: `ur1234567${index}`,
        }),
        {
          accountId: ACCOUNT_ID,
          sort,
          allowConnection: true,
          policy: "prewarm",
          queueDeadline: expect.any(Number) as unknown,
        },
      );
    }
    expect(console.log).toHaveBeenCalledWith(
      expect.stringMatching(/^Prewarmed 2\/2 lists in \d+ms$/),
    );
    const [[requestFunction, rawRequestArgs], [finishFunction, finishArgs]] =
      prewarmCalls();
    expect(requestFunction).toBe("request_list_prewarm");
    expectRequest(rawRequestArgs);
    const requestArgs = requestPrewarmArgs.parse(rawRequestArgs);
    expect(finishFunction).toBe("finish_list_prewarm");
    expect(finishArgs).toEqual({
      ...requestArgs,
      p_completed_generation: 1,
    });
  });

  it("releases a completed lease so a later save can prewarm", async () => {
    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true);
    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true);

    expect(getListCatalog).toHaveBeenCalledTimes(2);
    expect(prewarmCalls()).toHaveLength(4);
  });

  it("continues the batch when one prewarm fails", async () => {
    imdb.watchlists.delete(savedList(0).sourceRef);
    const error = vi.spyOn(console, "error");

    await expect(
      prewarmLists(ACCOUNT_ID, [savedList(0), savedList(1)], true),
    ).resolves.toBeUndefined();

    expect(getListCatalog).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      `Failed to prewarm list ${LIST_IDS[0]}:`,
      expect.any(Error),
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringMatching(/^Prewarmed 1\/2 lists in \d+ms$/),
    );
  });

  it("reads at most ten Source lists at once", async () => {
    const reads = holdReads();
    const lists = Array.from({ length: 11 }, (_, index) => benchList(index, 0));

    const batch = prewarmLists(ACCOUNT_ID, lists, true);

    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, index) => reads.arrived(index)),
      );
      expect(getListCatalog).toHaveBeenCalledTimes(10);
    } finally {
      reads.finishAll();
    }
    await batch;
    expect(getListCatalog).toHaveBeenCalledTimes(11);
  });

  it("counts each Source list of a merged List against the limit", async () => {
    const reads = holdReads();
    const lists = Array.from({ length: 3 }, (_, index) => benchList(index, 4));

    const batch = prewarmLists(ACCOUNT_ID, lists, true);

    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, index) => reads.arrived(index)),
      );
      expect(getListCatalog).toHaveBeenCalledTimes(2);
    } finally {
      reads.finishAll();
    }
    await batch;
    expect(getListCatalog).toHaveBeenCalledTimes(3);
  });

  it("picks up a cross-instance request after the active batch", async () => {
    const reads = holdReads();
    const changedLists = [...SAVED_LISTS, savedList(1)];

    const first = prewarmLists(ACCOUNT_ID, SAVED_LISTS, true);
    try {
      await reads.arrived(0);
      expect(getListCatalog).toHaveBeenCalledOnce();
      saveLists([savedList(1)]);
      await prewarmLists(ACCOUNT_ID, changedLists, true);

      expect(getListCatalog).toHaveBeenCalledOnce();
      reads.finish(0);
      await Promise.all([reads.arrived(1), reads.arrived(2)]);
      expect(getListCatalog).toHaveBeenCalledTimes(3);
      reads.finish(1);
      reads.finish(2);
    } finally {
      reads.finishAll();
    }
    await first;
    expect(readListIds()).toEqual([LIST_IDS[0], LIST_IDS[0], LIST_IDS[1]]);
  });

  it("records the request without starting another worker when the lease is held", async () => {
    const [account] = db.getTable("accounts");
    account.prewarm_lease_token = "another-instance";
    account.prewarm_locked_until = new Date(Date.now() + 60_000).toISOString();

    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true);

    const [[functionName, args]] = prewarmCalls();
    expect(functionName).toBe("request_list_prewarm");
    expectRequest(args);
    expect(getListCatalog).not.toHaveBeenCalled();
  });

  it("fails closed when the database request cannot be recorded", async () => {
    const error = vi.spyOn(console, "error");
    db.unavailable = true;

    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true);

    expect(getListCatalog).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      `Failed to request prewarm for ${ACCOUNT_ID}:`,
      expect.objectContaining({ message: "database unavailable" }),
    );
  });

  it("reloads updated account settings before running a queued prewarm pass", async () => {
    const reads = holdReads();
    const movies = titles("movie", 2);
    imdb.watchlists.set(savedList(0).sourceRef, movies);

    const first = prewarmLists(ACCOUNT_ID, SAVED_LISTS, true, {
      posterSource: "imdb",
      rpdbApiKey: null,
      metadataLanguage: "en-US",
    });
    try {
      await reads.arrived(0);
      db.getTable("accounts")[0].metadata_language = "it-IT";
      await prewarmLists(ACCOUNT_ID, SAVED_LISTS, true, {
        posterSource: "imdb",
        rpdbApiKey: null,
        metadataLanguage: "it-IT",
      });
      reads.finish(0);
    } finally {
      reads.finishAll();
    }
    await first;
    expect(findTranslations).toHaveBeenCalledWith("it-IT", expect.any(Array), {
      budgetMs: Infinity,
    });
  });

  it("never reads through a Connection when a Legacy alias saved", async () => {
    await prewarmLists(ACCOUNT_ID, SAVED_LISTS, false);

    expect(getListCatalog).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ allowConnection: false }),
    );
  });
});
