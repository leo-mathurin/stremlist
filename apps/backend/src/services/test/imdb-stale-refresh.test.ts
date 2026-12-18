import { randomUUID } from "node:crypto";
import { parseSortOption, SORT_OPTIONS } from "@stremlist/shared/constants";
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
import app from "../../index";
import { OWN_LIST_FRESHNESS_MS } from "../../providers/freshness";
import { currentReadPriority } from "../../providers/read-priority";
import {
  seedAccount,
  seedConnection,
  seedList,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import {
  FakeImdb,
  IMDB_GRAPHQL,
  imdbTitle,
} from "../../test/helpers/imdb.test-utils";
import { metasBody, readJson } from "../../test/helpers/json";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc, rpcCallsOf } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  r2Bytes,
  r2Objects,
  r2Unreadable,
  resetR2,
} from "../../test/helpers/r2.test-utils";
import { forgetAccountContextCache } from "../account-context";
import { CATALOG_PAGE_SIZE, LARGE_CATALOG_SIZE } from "../catalog-pages";
import { sortCatalog } from "../catalog-sort";
import { getConnectionAccess } from "../connections";
import {
  IMDB_BACKGROUND_REFRESH_CONCURRENCY,
  IMDB_BACKGROUND_REFRESH_MAX_PENDING,
  IMDB_STALE_REVALIDATE_MAX_AGE_MS,
  isPublicImdbStaleRefreshSource,
  isWithinImdbStaleWindow,
  resetImdbStaleRefreshState,
} from "../imdb-stale-refresh";
import {
  deleteCachedList,
  forgetMemoryCache,
  getCachedList,
  getCachedSortedPage,
  markCachedListStale,
  storeFirstPage,
  writeCachedList,
} from "../list-cache";
import type { SourceMeta } from "../list-cache";
import { prewarmLists } from "../list-prewarm";
import { getListCatalog, ListUnavailableError } from "../lists";
import { toFilterableMeta } from "../merged-lists";

const BUCKET = "http://r2.test/test-bucket";
const ACCOUNT_ID = "sl_0000000000000000000000";
const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();

interface R2Request {
  method: string;
  key: string;
}

const r2Sent: R2Request[] = [];

server.events.on("request:start", ({ request }) => {
  if (!request.url.startsWith(`${BUCKET}/`)) return;
  r2Sent.push({
    method: request.method,
    key: decodeURIComponent(new URL(request.url).pathname).slice(
      "/test-bucket/".length,
    ),
  });
});

function keysFor(listId: string, fragment = "") {
  return [...r2Objects.keys()].filter(
    (key) => key.startsWith(`watchlists/${listId}/`) && key.includes(fragment),
  );
}

function makeLargeCatalog(count = LARGE_CATALOG_SIZE + 50) {
  const genres = ["Drama", "Action", "Comedy", "Thriller", "Sci-Fi"];
  const metas: SourceMeta[] = [];
  for (let i = 0; i < count; i += 1) {
    const isSeries = i % 5 === 0;
    const year = String(1965 + (i % 60));
    const rating = (5.0 + (i % 45) / 10).toFixed(1);
    const runtime = `${80 + (i % 50)}m`;
    const month = String(1 + (i % 12)).padStart(2, "0");
    const day = String(1 + (i % 28)).padStart(2, "0");
    metas.push({
      id: `tt${String(2000000 + i)}`,
      type: isSeries ? "series" : "movie",
      name: `Title ${String((i * 73) % count).padStart(4, "0")}`,
      poster: `https://m.media-amazon.com/images/M/MV5B${String(i).padStart(8, "0")}.jpg`,
      posterShape: "poster",
      genres: [genres[i % genres.length]],
      description: `Description ${i}`,
      imdbRating: rating,
      releaseInfo: year,
      runtime,
      released: `${year}-${month}-${day}T00:00:00.000Z`,
    });
  }
  return metas;
}

function readImdbOperation(body: unknown) {
  return z
    .object({
      operationName: z.string(),
      variables: z.record(z.string(), z.unknown()),
    })
    .parse(body);
}

let clock = Date.parse("2026-10-01T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  clock += 48 * 60 * 60_000;
  vi.setSystemTime(clock);
  useTestEncryptionKey();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  resetImdbStaleRefreshState();
  forgetAccountContextCache();
  imdb.reset();
  r2Sent.length = 0;
  server.use(imdb.handler);
});

afterEach(async () => {
  resetImdbStaleRefreshState();
  await background.settle();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("public IMDb stale-while-revalidate lifecycle", () => {
  it.each(["ls9500001", "ur9500002"] as const)(
    "serves exact page 1 for all 13 sorts of expired %s after lightweight validate, with one coalesced non-blocking background refresh",
    async (sourceRef) => {
      const listId = randomUUID();
      const source = { provider: "imdb" as const, sourceRef };
      const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 80);
      const updated = [
        ...initial,
        {
          ...initial[0],
          id: "tt9999001",
          type: "movie" as const,
          name: "AAA Freshly Added",
          imdbRating: "9.9",
          releaseInfo: "2026",
        },
      ];
      if (sourceRef.startsWith("ls")) imdb.lists.set(sourceRef, updated);
      else imdb.watchlists.set(sourceRef, updated);

      const generation = await writeCachedList(
        listId,
        { metas: initial },
        new Date(clock),
        source,
      );
      await background.settle();

      vi.setSystemTime(clock + OWN_LIST_FRESHNESS_MS + 15 * 60_000);
      forgetMemoryCache();
      r2Sent.length = 0;
      for (const key of keysFor(listId, "/generations/")) {
        r2Unreadable.add(key);
      }

      const bgStarted = Promise.withResolvers<void>();
      const releaseBg = Promise.withResolvers<void>();
      const pagePriorities: string[] = [];
      let fullPageCalls = 0;
      let validateCalls = 0;

      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { operationName } = readImdbOperation(
            await request.clone().json(),
          );
          if (
            operationName === "ValidateList" ||
            operationName === "ValidateWatchlist"
          ) {
            validateCalls += 1;
            return imdb.answer(request);
          }
          fullPageCalls += 1;
          pagePriorities.push(currentReadPriority());
          bgStarted.resolve();
          await releaseBg.promise;
          return imdb.answer(request);
        }),
      );

      try {
        for (const option of SORT_OPTIONS) {
          const sort = parseSortOption(option.value);
          const result = await getListCatalog(
            { id: listId, provider: "imdb", sourceRef },
            {
              accountId: ACCOUNT_ID,
              sort,
              prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
              allowConnection: false,
              policy: "catalog",
            },
          );
          const expected = sortCatalog(initial, sort, generation)
            .filter((meta) => meta.type === "movie")
            .slice(0, CATALOG_PAGE_SIZE)
            .map(toFilterableMeta);
          expect(result.metas).toEqual(expected);
        }

        await bgStarted.promise;
        expect(validateCalls).toBeGreaterThanOrEqual(1);
        expect(fullPageCalls).toBe(1);
        expect(pagePriorities).toEqual(["background"]);
        expect(
          r2Sent.filter((req) => req.key.includes("/generations/")),
        ).toEqual([]);
      } finally {
        releaseBg.resolve();
      }

      await background.settle();
      r2Unreadable.clear();

      expect(fullPageCalls).toBe(1);
      const refreshed = await getCachedList(listId, source);
      expect(refreshed?.data.metas.some((m) => m.id === "tt9999001")).toBe(
        true,
      );
      expect(refreshed?.generation).not.toBe(generation);
      expect(db.getTable("letterboxd_request_log")).toHaveLength(0);
    },
  );

  it("keeps pagination, filters, search and non-canonical sorts consistent on the same stale generation", async () => {
    const account = seedAccount();
    const listId = randomUUID();
    const sourceRef = "ls9500003";
    seedList(account.id, {
      id: listId,
      provider: "imdb",
      source_ref: sourceRef,
      sort_option: "random",
    });

    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 120);
    imdb.lists.set(sourceRef, initial);
    const generation = await writeCachedList(
      listId,
      { metas: initial },
      new Date(clock),
      { provider: "imdb", sourceRef },
    );
    await background.settle();

    vi.setSystemTime(clock + 30 * 60_000);
    forgetMemoryCache();

    const releaseBg = Promise.withResolvers<void>();
    let fullPageCalls = 0;
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { operationName } = readImdbOperation(
          await request.clone().json(),
        );
        if (operationName === "ValidateList") return imdb.answer(request);
        fullPageCalls += 1;
        await releaseBg.promise;
        return imdb.answer(request);
      }),
    );

    try {
      const page1Res = await app.request(
        `/${account.id}/catalog/movie/wl-${listId}-movie.json`,
      );
      const page2Res = await app.request(
        `/${account.id}/catalog/movie/wl-${listId}-movie/skip=100.json`,
      );
      const actionRes = await app.request(
        `/${account.id}/catalog/movie/wl-${listId}-movie/genre=Action.json`,
      );
      const shortestRes = await app.request(
        `/${account.id}/catalog/movie/wl-${listId}-movie/genre=Shortest.json`,
      );
      const target = initial.find((m) => m.type === "movie");
      if (!target) throw new Error("Expected movie");
      const searchRes = await app.request(
        `/${account.id}/catalog/movie/wl-${listId}-movie/search=${encodeURIComponent(target.name)}.json`,
      );

      const page1 = (await readJson(page1Res, metasBody)).metas;
      const page2 = (await readJson(page2Res, metasBody)).metas;
      const action = (await readJson(actionRes, metasBody)).metas;
      const shortest = (await readJson(shortestRes, metasBody)).metas;
      const searched = (await readJson(searchRes, metasBody)).metas;

      const expectedRandom = sortCatalog(
        initial,
        { by: "random", order: "asc" },
        generation,
      ).filter((m) => m.type === "movie");
      expect(page1.map((m) => m.id)).toEqual(
        expectedRandom.slice(0, 100).map((m) => m.id),
      );
      expect(page2.map((m) => m.id)).toEqual(
        expectedRandom.slice(100, 200).map((m) => m.id),
      );
      expect(new Set([...page1, ...page2].map((m) => m.id)).size).toBe(200);
      expect(action.every((m) => m.genres.includes("Action"))).toBe(true);
      expect(action).toHaveLength(CATALOG_PAGE_SIZE);
      expect(shortest.map((m) => m.id)).toEqual(
        sortCatalog(
          initial,
          {
            by: "runtime",
            order: "asc",
            tieBreak: { by: "random", order: "asc" },
          },
          generation,
        )
          .filter((m) => m.type === "movie")
          .slice(0, CATALOG_PAGE_SIZE)
          .map((m) => m.id),
      );
      expect(searched.map((m) => m.id)).toContain(target.id);
      expect(fullPageCalls).toBeLessThanOrEqual(1);
    } finally {
      releaseBg.resolve();
    }
    await background.settle();
    expect(fullPageCalls).toBe(1);
  });

  it("uses the full snapshot over a partial page and skips validation on a cold read", async () => {
    const listId = randomUUID();
    const sourceRef = "ls9500004";
    const source = { provider: "imdb" as const, sourceRef };
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 20);
    imdb.lists.set(sourceRef, initial);

    await writeCachedList(listId, { metas: initial }, new Date(clock), source);
    await background.settle();

    vi.setSystemTime(clock + 30 * 60_000);
    const freshPrepared = initial
      .filter((m) => m.type === "movie")
      .slice(0, CATALOG_PAGE_SIZE);
    await storeFirstPage(
      listId,
      source,
      "movie",
      Date.now() - 30_000,
      freshPrepared,
      { reverse: false },
    );

    forgetMemoryCache();
    r2Sent.length = 0;
    for (const key of keysFor(listId, "/generations/")) {
      r2Unreadable.add(key);
    }
    const res = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "added_at", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(res.metas.map((m) => m.id)).toEqual(freshPrepared.map((m) => m.id));
    expect(imdb.requestsOf("ValidateList")).toHaveLength(1);
    expect(r2Sent.filter((req) => req.key.includes("/generations/"))).toEqual(
      [],
    );
    await background.settle();

    r2Unreadable.clear();
    const coldListId = randomUUID();
    const coldRef = "ls9500005";
    const movies = initial.filter((m) => m.type === "movie").slice(0, 150);
    imdb.lists.set(coldRef, movies);
    imdb.requests.length = 0;
    server.use(imdb.handler);

    const coldRes = await getListCatalog(
      { id: coldListId, provider: "imdb", sourceRef: coldRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "added_at", order: "desc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(coldRes.metas.map((m) => m.id)).toEqual(
      movies
        .toReversed()
        .slice(0, CATALOG_PAGE_SIZE)
        .map((m) => m.id),
    );
    expect(imdb.requestsOf("ValidateList")).toHaveLength(0);
  });

  it.each([
    ["ls9500010", "private"],
    ["ls9500011", "not_found"],
    ["ur9500012", "private"],
    ["ur9500013", "not_found"],
  ] as const)(
    "refuses and purges revoked %s (%s) on expired revalidation without ever serving stale titles",
    async (sourceRef, revocation) => {
      const account = seedAccount();
      const listId = randomUUID();
      const source = { provider: "imdb" as const, sourceRef };
      seedList(account.id, {
        id: listId,
        provider: "imdb",
        source_ref: sourceRef,
        sort_option: "rating-desc",
      });

      const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 20);
      await writeCachedList(
        listId,
        { metas: initial },
        new Date(clock),
        source,
      );
      await background.settle();
      await storeFirstPage(
        listId,
        source,
        "movie",
        clock,
        initial.filter((m) => m.type === "movie").slice(0, CATALOG_PAGE_SIZE),
      );
      expect(keysFor(listId, "/sorted-pages/")).toHaveLength(1);
      expect(keysFor(listId, "/generations/")).toHaveLength(1);

      if (revocation === "private") {
        if (sourceRef.startsWith("ls")) imdb.lists.set(sourceRef, "private");
        else imdb.watchlists.set(sourceRef, "private");
      } else {
        imdb.lists.delete(sourceRef);
        imdb.watchlists.delete(sourceRef);
      }

      vi.setSystemTime(clock + 30 * 60_000);
      forgetMemoryCache();
      imdb.requests.length = 0;

      const res = await app.request(
        `/${account.id}/catalog/movie/wl-${listId}-movie.json`,
      );
      expect(res.status).toBe(200);
      const body = await readJson(res, metasBody);
      expect(body.metas.map((m) => m.id)).toEqual([
        `stremlist:unavailable:${revocation}`,
      ]);

      const expectedValidateOp = sourceRef.startsWith("ls")
        ? "ValidateList"
        : "ValidateWatchlist";
      expect(imdb.requestsOf(expectedValidateOp)).toHaveLength(1);
      if (revocation === "private") {
        expect(imdb.requestsOf("ListPage")).toHaveLength(0);
        expect(imdb.requestsOf("WatchListPage")).toHaveLength(0);
      }

      expect(keysFor(listId, "/generations/")).toEqual([]);
      expect(keysFor(listId, "/sorted-pages/")).toEqual([]);
      expect(keysFor(listId, "first-")).toEqual([]);
      expect(await getCachedList(listId, source)).toBeNull();
      expect(
        await getCachedSortedPage(listId, "movie", "rating-desc", { source }),
      ).toBeNull();
    },
  );

  it("purges R2 cache if the list becomes private while the background refresh is running", async () => {
    const listId = randomUUID();
    const sourceRef = "ls9500014";
    const source = { provider: "imdb" as const, sourceRef };
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 20);
    imdb.lists.set(sourceRef, initial);

    await writeCachedList(listId, { metas: initial }, new Date(clock), source);
    await background.settle();

    vi.setSystemTime(clock + 30 * 60_000);
    forgetMemoryCache();

    const bgArrived = Promise.withResolvers<void>();
    const releaseBg = Promise.withResolvers<void>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { operationName } = readImdbOperation(
          await request.clone().json(),
        );
        if (operationName === "ValidateList") return imdb.answer(request);
        bgArrived.resolve();
        await releaseBg.promise;
        return imdb.answer(request);
      }),
    );

    try {
      const first = await getListCatalog(
        { id: listId, provider: "imdb", sourceRef },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "title", order: "asc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      );
      expect(first.metas).toHaveLength(CATALOG_PAGE_SIZE);
      await bgArrived.promise;
      imdb.lists.set(sourceRef, "private");
    } finally {
      releaseBg.resolve();
    }
    await background.settle();

    expect(keysFor(listId, "/generations/")).toEqual([]);
    expect(keysFor(listId, "/sorted-pages/")).toEqual([]);
    await expect(
      getListCatalog(
        { id: listId, provider: "imdb", sourceRef },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "title", order: "asc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      ),
    ).rejects.toMatchObject({ reason: "private" });
  });

  it.each([
    ["title-asc", 1050],
    ["added_at-desc", 1050],
    ["random", 1050],
    ["added_at-desc", 100],
  ] as const)(
    "keeps %s offsets stable for %i items across a completed background publication on a cold instance",
    async (sort, count) => {
      const account = seedAccount();
      const id = randomUUID();
      const source = { provider: "imdb" as const, sourceRef: "ls9500016" };
      seedList(account.id, {
        id,
        provider: source.provider,
        source_ref: source.sourceRef,
        sort_option: sort,
      });
      const initial =
        count === 100
          ? makeLargeCatalog(125).filter((m) => m.type === "movie")
          : makeLargeCatalog(count);
      const gen = await writeCachedList(
        id,
        { metas: initial },
        new Date(clock),
        source,
      );
      await background.settle();
      const expected = sortCatalog(initial, parseSortOption(sort), gen)
        .filter((m) => m.type === "movie")
        .map((m) => m.id);
      const extra = { ...initial[1], id: "tt9999111", name: "AAA New" };
      imdb.lists.set(source.sourceRef, [...initial, extra]);
      vi.setSystemTime(clock + 15 * 60_000);
      const open = async (skip: number) => {
        forgetMemoryCache();
        const suffix = skip ? "/skip=" + String(skip) : "";
        const res = await app.request(
          "/" +
            account.id +
            "/catalog/movie/wl-" +
            id +
            "-movie" +
            suffix +
            ".json",
        );
        return (await readJson(res, metasBody)).metas.map((m) => m.id);
      };
      const first = await open(0);
      await background.settle();
      expect((await getCachedList(id, source))?.data.metas).toHaveLength(
        count + 1,
      );
      const second = await open(100);
      expect([...first, ...second]).toEqual(expected.slice(0, 200));
      expect(await open(0)).toEqual(first);
      vi.setSystemTime(clock + 18 * 60_000);
      const latest = await open(0);
      if (sort !== "random") expect(latest[0]).toBe(extra.id);
      expect(latest).not.toEqual(first);
    },
  );

  it.each([429, 503, "graphql"] as const)(
    "retains sorted pages during transient IMDb %s failures",
    async (status) => {
      const listId = randomUUID();
      const sourceRef = "ls9500015";
      const source = { provider: "imdb" as const, sourceRef };
      const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 20);
      await writeCachedList(
        listId,
        { metas: initial },
        new Date(clock),
        source,
      );
      await background.settle();

      vi.setSystemTime(clock + 30 * 60_000);
      forgetMemoryCache();
      for (const key of keysFor(listId, "/generations/")) {
        r2Unreadable.add(key);
      }
      server.use(
        http.post(IMDB_GRAPHQL, () =>
          status === "graphql"
            ? HttpResponse.json({
                errors: [
                  {
                    message: "Upstream failure",
                    extensions: { code: "INTERNAL_SERVER_ERROR" },
                  },
                ],
              })
            : new HttpResponse(null, { status }),
        ),
      );

      const results = await Promise.all(
        SORT_OPTIONS.map(({ value }) =>
          getListCatalog(
            { id: listId, provider: "imdb", sourceRef },
            {
              accountId: ACCOUNT_ID,
              sort: parseSortOption(value),
              prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
              allowConnection: false,
              policy: "catalog",
            },
          ),
        ),
      );
      for (const res of results)
        expect(res.metas).toHaveLength(CATALOG_PAGE_SIZE);
      expect(rpcCallsOf("record_list_refresh")).toHaveLength(1);
      expect(keysFor(listId, "/sorted-pages/")).toHaveLength(1);
      expect(keysFor(listId, "/generations/")).toHaveLength(1);
    },
  );

  it("revalidates small lists and enforces the max age bound, cachedAt=0, manual sync, source change, connections, and disabled IMDb", async () => {
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "imdb",
        sourceRef: "ur123456/ratings",
      }),
    ).toBe(false);
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "imdb",
        sourceRef: "imdb:top250",
      }),
    ).toBe(false);
    expect(isWithinImdbStaleWindow(0, OWN_LIST_FRESHNESS_MS, clock)).toBe(
      false,
    );
    expect(
      isWithinImdbStaleWindow(
        clock - IMDB_STALE_REVALIDATE_MAX_AGE_MS - 1,
        OWN_LIST_FRESHNESS_MS,
        clock,
      ),
    ).toBe(false);

    const oldListId = randomUUID();
    const oldRef = "ls9500020";
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 10);
    const freshMovie: SourceMeta = {
      ...initial[0],
      id: "tt8800001",
      type: "movie",
      name: "AAA Fresh Beyond Max Age",
    };
    await writeCachedList(oldListId, { metas: initial }, new Date(clock), {
      provider: "imdb",
      sourceRef: oldRef,
    });
    await background.settle();
    imdb.lists.set(oldRef, [freshMovie]);
    vi.setSystemTime(clock + IMDB_STALE_REVALIDATE_MAX_AGE_MS + 60_000);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const beyondAge = await getListCatalog(
      { id: oldListId, provider: "imdb", sourceRef: oldRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(beyondAge.metas.map((m) => m.id)).toEqual([freshMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(0);

    const smallListId = randomUUID();
    const smallRef = "ls9500021";
    const smallInitial = initial.slice(0, 25);
    const smallFresh: SourceMeta = {
      ...initial[0],
      id: "tt8800002",
      type: "movie",
      name: "AAA Fresh Small",
    };
    await writeCachedList(
      smallListId,
      { metas: smallInitial },
      new Date(Date.now() - 30 * 60_000),
      { provider: "imdb", sourceRef: smallRef },
    );
    imdb.lists.set(smallRef, [smallFresh]);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const smallRes = await getListCatalog(
      { id: smallListId, provider: "imdb", sourceRef: smallRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(smallRes.metas.map((m) => m.id)).toEqual(
      sortCatalog(smallInitial, { by: "title", order: "asc" }, "").map(
        (m) => m.id,
      ),
    );
    expect(imdb.requestsOf("ValidateList")).toHaveLength(1);
    await background.settle();
    expect(
      (await getCachedList(smallListId))?.data.metas.map((m) => m.id),
    ).toEqual([smallFresh.id]);

    const mediumId = randomUUID();
    const mediumRef = "ls9501021";
    const medium = initial.slice(0, 751);
    await writeCachedList(
      mediumId,
      { metas: medium },
      new Date(Date.now() - 30 * 60_000),
      { provider: "imdb", sourceRef: mediumRef },
    );
    imdb.lists.set(mediumRef, [smallFresh]);
    imdb.requests.length = 0;
    const mediumRes = await getListCatalog(
      { id: mediumId, provider: "imdb", sourceRef: mediumRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(mediumRes.metas).toHaveLength(medium.length);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(1);
    await background.settle();
    expect(
      (await getCachedList(mediumId))?.data.metas.map((m) => m.id),
    ).toEqual([smallFresh.id]);

    const staleMarkId = randomUUID();
    const staleMarkRef = "ls9500022";
    await writeCachedList(staleMarkId, { metas: initial }, new Date(), {
      provider: "imdb",
      sourceRef: staleMarkRef,
    });
    await background.settle();
    await markCachedListStale(staleMarkId);
    imdb.lists.set(staleMarkRef, [freshMovie]);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const staleMarkRes = await getListCatalog(
      { id: staleMarkId, provider: "imdb", sourceRef: staleMarkRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(staleMarkRes.metas.map((m) => m.id)).toEqual([freshMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(0);

    const manualId = randomUUID();
    const manualRef = "ls9500023";
    await writeCachedList(
      manualId,
      { metas: initial },
      new Date(Date.now() - 30 * 60_000),
      { provider: "imdb", sourceRef: manualRef },
    );
    await background.settle();
    imdb.lists.set(manualRef, [freshMovie]);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const manualRes = await getListCatalog(
      { id: manualId, provider: "imdb", sourceRef: manualRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        allowConnection: false,
        policy: "manual",
      },
    );
    expect(manualRes.metas.map((m) => m.id)).toEqual([freshMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(0);

    const editedId = randomUUID();
    await writeCachedList(
      editedId,
      { metas: initial },
      new Date(Date.now() - 30 * 60_000),
      { provider: "imdb", sourceRef: "ls9500024" },
    );
    await background.settle();
    imdb.lists.set("ls9500025", [freshMovie]);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const editedRes = await getListCatalog(
      { id: editedId, provider: "imdb", sourceRef: "ls9500025" },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(editedRes.metas.map((m) => m.id)).toEqual([freshMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(0);

    const account = seedAccount();
    seedConnection(account.id, "trakt");
    const conn = await getConnectionAccess(account.id, "trakt");
    if (!conn) throw new Error("Expected connection");
    const connId = randomUUID();
    const connRef = "ls9500026";
    await writeCachedList(
      connId,
      { metas: initial },
      new Date(Date.now() - 30 * 60_000),
      { provider: "imdb", sourceRef: connRef },
      conn.identity,
    );
    await background.settle();
    imdb.lists.set(connRef, [freshMovie]);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const connRes = await getListCatalog(
      { id: connId, provider: "imdb", sourceRef: connRef },
      {
        accountId: account.id,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(connRes.metas.map((m) => m.id)).toEqual([freshMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(0);

    const disabledId = randomUUID();
    const disabledRef = "ls9500027";
    await writeCachedList(
      disabledId,
      { metas: initial },
      new Date(Date.now() - 30 * 60_000),
      { provider: "imdb", sourceRef: disabledRef },
    );
    await background.settle();
    vi.stubEnv("DISABLED_PROVIDERS", "imdb");
    forgetMemoryCache();
    imdb.requests.length = 0;

    const disabledRes = await getListCatalog(
      { id: disabledId, provider: "imdb", sourceRef: disabledRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(disabledRes.metas.length).toBeGreaterThanOrEqual(CATALOG_PAGE_SIZE);
    expect(imdb.requests).toEqual([]);
  });

  it("coalesces concurrent validations and background refreshes per source across lists, bounds concurrency & backlog, and never blocks interactive reads", async () => {
    const sharedRef = "ls9500030";
    const listA = randomUUID();
    const listB = randomUUID();
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 10);
    const updated = [
      ...initial,
      {
        ...initial[0],
        id: "tt9999030",
        type: "movie" as const,
        name: "AAA Shared Update",
      },
    ];
    imdb.lists.set(sharedRef, updated);

    await Promise.all([
      writeCachedList(listA, { metas: initial }, new Date(clock), {
        provider: "imdb",
        sourceRef: sharedRef,
      }),
      writeCachedList(listB, { metas: initial }, new Date(clock), {
        provider: "imdb",
        sourceRef: sharedRef,
      }),
    ]);
    await background.settle();

    vi.setSystemTime(clock + 30 * 60_000);
    forgetMemoryCache();
    imdb.requests.length = 0;

    const [resA, resB] = await Promise.all([
      getListCatalog(
        { id: listA, provider: "imdb", sourceRef: sharedRef },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "rating", order: "desc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      ),
      getListCatalog(
        { id: listB, provider: "imdb", sourceRef: sharedRef },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "title", order: "asc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      ),
    ]);
    await background.settle();

    expect(resA.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(resB.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(1);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    expect(
      (await getCachedList(listA))?.data.metas.some(
        (m) => m.id === "tt9999030",
      ),
    ).toBe(true);
    expect(
      (await getCachedList(listB))?.data.metas.some(
        (m) => m.id === "tt9999030",
      ),
    ).toBe(true);

    const burstCount =
      IMDB_BACKGROUND_REFRESH_CONCURRENCY +
      IMDB_BACKGROUND_REFRESH_MAX_PENDING +
      4;
    const burst = Array.from({ length: burstCount }, (_, i) => ({
      listId: randomUUID(),
      sourceRef: `ls951${String(i).padStart(4, "0")}`,
    }));
    const interactiveRef = "ls9599999";
    const interactiveMovie = {
      ...initial[0],
      id: "tt9599999",
      type: "movie" as const,
      name: "Interactive Small",
    };
    imdb.lists.set(interactiveRef, [interactiveMovie]);
    imdb.titles.set(interactiveMovie.id, interactiveMovie);

    for (const item of burst) {
      imdb.lists.set(item.sourceRef, initial);
      await writeCachedList(item.listId, { metas: initial }, new Date(clock), {
        provider: "imdb",
        sourceRef: item.sourceRef,
      });
    }
    await background.settle();
    vi.setSystemTime(clock + 45 * 60_000);
    forgetMemoryCache();

    let inFlightBg = 0;
    let maxConcurrentBg = 0;
    let totalBgCalls = 0;
    const bgFullStarted = Promise.withResolvers<void>();
    const releaseBg = Promise.withResolvers<void>();

    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { operationName, variables } = readImdbOperation(
          await request.clone().json(),
        );
        if (operationName === "ValidateList") return imdb.answer(request);
        if (
          variables.listId === interactiveRef ||
          operationName === "TitlesById"
        )
          return imdb.answer(request);
        totalBgCalls += 1;
        inFlightBg += 1;
        maxConcurrentBg = Math.max(maxConcurrentBg, inFlightBg);
        if (inFlightBg >= IMDB_BACKGROUND_REFRESH_CONCURRENCY) {
          bgFullStarted.resolve();
        }
        try {
          await releaseBg.promise;
          return imdb.answer(request);
        } finally {
          inFlightBg -= 1;
        }
      }),
    );

    try {
      await Promise.all(
        burst.map((item) =>
          getListCatalog(
            { id: item.listId, provider: "imdb", sourceRef: item.sourceRef },
            {
              accountId: ACCOUNT_ID,
              sort: { by: "year", order: "desc" },
              prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
              allowConnection: false,
              policy: "catalog",
            },
          ),
        ),
      );
      await bgFullStarted.promise;

      const interactive = await getListCatalog(
        { id: randomUUID(), provider: "imdb", sourceRef: interactiveRef },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "title", order: "asc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      );
      expect(interactive.metas.map((m) => m.id)).toEqual([interactiveMovie.id]);
    } finally {
      releaseBg.resolve();
    }
    await background.settle();

    expect(maxConcurrentBg).toBe(IMDB_BACKGROUND_REFRESH_CONCURRENCY);
    expect(totalBgCalls).toBeLessThanOrEqual(
      IMDB_BACKGROUND_REFRESH_CONCURRENCY + IMDB_BACKGROUND_REFRESH_MAX_PENDING,
    );
  });

  it("never writes after deletion (same-instance abort or cross-instance tombstone) or after a source change", async () => {
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 10);

    const deletedId = randomUUID();
    const deletedRef = "ls9500040";
    imdb.lists.set(deletedRef, initial);
    await writeCachedList(deletedId, { metas: initial }, new Date(clock), {
      provider: "imdb",
      sourceRef: deletedRef,
    });
    await background.settle();

    vi.setSystemTime(clock + 30 * 60_000);
    forgetMemoryCache();

    const bgArrived = Promise.withResolvers<void>();
    const releaseBg = Promise.withResolvers<void>();
    let aborted = false;
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { operationName } = readImdbOperation(
          await request.clone().json(),
        );
        if (operationName === "ValidateList") return imdb.answer(request);
        request.signal.addEventListener("abort", () => {
          aborted = true;
        });
        bgArrived.resolve();
        await releaseBg.promise;
        return imdb.answer(request);
      }),
    );

    try {
      await getListCatalog(
        { id: deletedId, provider: "imdb", sourceRef: deletedRef },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "rating", order: "desc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      );
      await bgArrived.promise;
      await deleteCachedList(deletedId);
    } finally {
      releaseBg.resolve();
    }
    await background.settle();

    expect(aborted).toBe(true);
    expect(keysFor(deletedId, "/generations/")).toEqual([]);
    expect(keysFor(deletedId, "/sorted-pages/")).toEqual([]);
    expect(await getCachedList(deletedId)).toBeNull();

    const crossId = randomUUID();
    const crossRef = "ls9500041";
    await writeCachedList(crossId, { metas: initial }, new Date(clock), {
      provider: "imdb",
      sourceRef: crossRef,
    });
    await background.settle();
    await deleteCachedList(crossId);
    forgetMemoryCache();

    const skipped = await writeCachedList(
      crossId,
      { metas: initial },
      new Date(),
      { provider: "imdb", sourceRef: crossRef },
      undefined,
      new Date(),
      { onlyUpdateExisting: true },
    );
    expect(skipped).toBeNull();
    expect(keysFor(crossId, "/generations/")).toEqual([]);
    expect(keysFor(crossId, "/sorted-pages/")).toEqual([]);

    const switchedId = randomUUID();
    await writeCachedList(switchedId, { metas: initial }, new Date(), {
      provider: "imdb",
      sourceRef: "ls9500042",
    });
    await background.settle();
    const switchedSkip = await writeCachedList(
      switchedId,
      { metas: [initial[0]] },
      new Date(),
      { provider: "imdb", sourceRef: "ls9500041" },
      undefined,
      new Date(),
      { onlyUpdateExisting: true },
    );
    expect(switchedSkip).toBeNull();
    expect(
      (
        await getCachedList(switchedId, {
          provider: "imdb",
          sourceRef: "ls9500042",
        })
      )?.data.metas,
    ).toHaveLength(initial.length);
  });

  it("ensures save prewarm completes full initial preparation including sorted-pages for cold reopens", async () => {
    const account = seedAccount();
    const listId = randomUUID();
    const sourceRef = "ls9500050";
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 40);
    imdb.lists.set(sourceRef, initial);
    seedList(account.id, {
      id: listId,
      provider: "imdb",
      source_ref: sourceRef,
      sort_option: "rating-desc",
    });

    await prewarmLists(
      account.id,
      [
        {
          id: listId,
          provider: "imdb",
          sourceRef,
          catalogTitle: "Big List",
          sortOption: "rating-desc",
          displayMode: "split",
          position: 0,
        },
      ],
      true,
    );

    expect(keysFor(listId, "/generations/")).toHaveLength(1);
    expect(keysFor(listId, "/sorted-pages/")).toHaveLength(1);

    forgetMemoryCache();
    imdb.reset();
    r2Sent.length = 0;
    for (const key of keysFor(listId, "/generations/")) {
      r2Unreadable.add(key);
    }

    const coldReopen = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: account.id,
        sort: { by: "title", order: "desc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(coldReopen.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(imdb.requests).toEqual([]);
    expect(r2Sent.filter((req) => req.key.includes("/generations/"))).toEqual(
      [],
    );

    r2Unreadable.clear();
    for (const key of keysFor(listId, "/sorted-pages/")) {
      r2Objects.delete(key);
    }
    forgetMemoryCache();
    await prewarmLists(
      account.id,
      [
        {
          id: listId,
          provider: "imdb",
          sourceRef,
          catalogTitle: "Big List",
          sortOption: "rating-desc",
          displayMode: "split",
          position: 0,
        },
      ],
      true,
    );
    expect(keysFor(listId, "/sorted-pages/")).toHaveLength(1);
  });

  it("handles ListUnavailableError propagation cleanly on revoked direct getListCatalog calls", async () => {
    const listId = randomUUID();
    const sourceRef = "ls9500060";
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 10);
    await writeCachedList(listId, { metas: initial }, new Date(clock), {
      provider: "imdb",
      sourceRef,
    });
    await background.settle();
    imdb.lists.set(sourceRef, "private");
    vi.setSystemTime(clock + 20 * 60_000);
    forgetMemoryCache();

    const caught = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "runtime", order: "desc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    ).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(ListUnavailableError);
    expect(caught).toMatchObject({
      provider: "imdb",
      sourceRef,
      reason: "private",
      queued: false,
    });
  });

  it("handles paged IMDb responses with exact order after background refresh completes", async () => {
    const listId = randomUUID();
    const sourceRef = "ls9500070";
    const source = { provider: "imdb" as const, sourceRef };
    const initial = makeLargeCatalog(LARGE_CATALOG_SIZE + 10);
    await writeCachedList(listId, { metas: initial }, new Date(clock), source);
    await background.settle();

    const page1Titles = initial.slice(0, 600);
    const page2Titles = [
      ...initial.slice(600),
      {
        ...initial[0],
        id: "tt9999070",
        type: "movie" as const,
        name: "AAA Paged New",
        imdbRating: "9.9",
      },
    ];

    vi.setSystemTime(clock + 20 * 60_000);
    forgetMemoryCache();
    const seenOps: string[] = [];

    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { operationName, variables } = readImdbOperation(
          await request.clone().json(),
        );
        seenOps.push(operationName);
        if (operationName === "ValidateList") {
          return HttpResponse.json({
            data: { list: { id: sourceRef, visibility: { id: "PUBLIC" } } },
          });
        }
        const after = variables.after;
        const batch = after === null ? page1Titles : page2Titles;
        const hasNextPage = after === null;
        return HttpResponse.json({
          data: {
            list: {
              id: sourceRef,
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: page1Titles.length + page2Titles.length,
                edges: batch.map((meta) => ({ listItem: imdbTitle(meta) })),
                pageInfo: {
                  hasNextPage,
                  endCursor: hasNextPage ? "page-2" : null,
                },
              },
            },
          },
        });
      }),
    );

    const immediate = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(immediate.metas[0]?.id).not.toBe("tt9999070");

    await background.settle();
    expect(seenOps).toEqual(["ValidateList", "ListPage", "ListPage"]);

    forgetMemoryCache();
    vi.setSystemTime(clock + 23 * 60_000);
    const afterRefresh = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: ACCOUNT_ID,
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(afterRefresh.metas[0]?.id).toBe("tt9999070");
  });

  it.each([
    {
      ref: "ur9500080",
      count: LARGE_CATALOG_SIZE + 40,
      type: "series",
      object: "/sorted-pages/",
    },
    { ref: "ls9500081", count: 30, type: "movie", object: "/generations/" },
  ] as const)(
    "reads $object while validating $ref and waits for permission",
    async ({ ref, count, type, object }) => {
      const id = randomUUID();
      const source = { provider: "imdb" as const, sourceRef: ref };
      const metas = makeLargeCatalog(count);
      (ref.startsWith("ur") ? imdb.watchlists : imdb.lists).set(ref, metas);
      await writeCachedList(id, { metas }, new Date(clock), source);
      await background.settle();
      vi.setSystemTime(clock + 30 * 60_000);
      forgetMemoryCache();
      r2Sent.length = 0;

      const validating = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { operationName } = readImdbOperation(
            await request.clone().json(),
          );
          if (operationName.startsWith("Validate")) {
            validating.resolve();
            await release.promise;
          }
          return imdb.answer(request);
        }),
      );
      let served = false;
      const pending = getListCatalog(
        { id, ...source },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "rating", order: "desc" },
          prefix: { type, limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      ).then((result) => {
        served = true;
        return result;
      });

      try {
        await validating.promise;
        await vi.waitFor(() =>
          expect(r2Sent.some((req) => req.key.includes(object))).toBe(true),
        );
        expect(served).toBe(false);
      } finally {
        release.resolve();
      }
      const result = await pending;
      expect(result.metas.length).toBeGreaterThan(0);
      if (type === "series") {
        expect(result.metas).toHaveLength(CATALOG_PAGE_SIZE);
        expect(result.metas.every((m) => m.type === type)).toBe(true);
        expect(r2Sent.some((req) => req.key.includes("/generations/"))).toBe(
          false,
        );
      }
    },
  );

  it("waits for validation during a burst of manifest reads", async () => {
    const id = randomUUID();
    const source = { provider: "imdb" as const, sourceRef: "ls9500083" };
    await writeCachedList(
      id,
      { metas: makeLargeCatalog(30) },
      new Date(clock),
      source,
    );
    imdb.lists.set(source.sourceRef, "private");
    vi.setSystemTime(clock + 30 * 60_000);
    forgetMemoryCache();
    r2Sent.length = 0;

    const release = Promise.withResolvers<void>();
    server.use(
      http.get(`${BUCKET}/watchlists/:id/manifest.json`, async ({ params }) => {
        if (params.id === id) return;
        await release.promise;
        return new HttpResponse(null, { status: 404 });
      }),
    );
    const busy = Array.from({ length: 12 }, () => getCachedList(randomUUID()));
    try {
      await expect(
        getListCatalog(
          { id, ...source },
          {
            accountId: ACCOUNT_ID,
            sort: { by: "rating", order: "desc" },
            allowConnection: false,
            policy: "catalog",
          },
        ),
      ).rejects.toMatchObject({ reason: "private" });
      expect(
        r2Sent.filter(
          (req) => req.method === "GET" && req.key.includes("/generations/"),
        ),
      ).toEqual([]);
    } finally {
      release.resolve();
      await Promise.all(busy);
    }
  });

  it.each([false, true])(
    "purges before a blocked R2 read completes and respects later saves (saved again: %s)",
    async (saveAgain) => {
      const id = randomUUID();
      const sourceRef = "ls9500082";
      const source = { provider: "imdb" as const, sourceRef };
      const metas = makeLargeCatalog(LARGE_CATALOG_SIZE + 20);
      const old = await writeCachedList(id, { metas }, new Date(clock), source);
      await background.settle();
      imdb.lists.set(sourceRef, "private");
      vi.setSystemTime(clock + 30 * 60_000);
      forgetMemoryCache();

      const blocked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const validate = Promise.withResolvers<void>();
      server.use(
        http.get(`${BUCKET}/*`, async ({ request }) => {
          const key = decodeURIComponent(new URL(request.url).pathname).slice(
            "/test-bucket/".length,
          );
          if (!key.includes("/sorted-pages/")) return;
          const bytes = r2Bytes(key);
          blocked.resolve();
          await release.promise;
          return new HttpResponse(bytes);
        }),
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          await validate.promise;
          return imdb.answer(request);
        }),
      );
      const load = getListCatalog(
        { id, ...source },
        {
          accountId: ACCOUNT_ID,
          sort: { by: "rating", order: "desc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      );
      await blocked.promise;
      const shared = getCachedSortedPage(id, "movie", "rating-desc", {
        source,
      });
      let next;
      try {
        validate.resolve();
        await expect(load).rejects.toMatchObject({ reason: "private" });
        expect(keysFor(id, "/generations/")).toEqual([]);
        expect(keysFor(id, "/sorted-pages/")).toEqual([]);
        if (saveAgain) {
          next = await writeCachedList(
            id,
            { metas: metas.slice(0, 5) },
            new Date(),
            source,
          );
        }
      } finally {
        release.resolve();
      }
      expect((await shared)?.generation).toBe(old);
      await background.settle();
      expect((await getCachedList(id, source))?.generation).toBe(next);
      forgetMemoryCache();
      expect((await getCachedList(id, source))?.generation).toBe(next);
    },
  );
});
