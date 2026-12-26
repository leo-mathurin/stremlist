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
import { z } from "zod";
import app from "../../index";
import {
  movie,
  seedAccount,
  seedList,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { untilSettled } from "../../test/helpers/clock.test-utils";
import { FakeImdb, IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import { db, resetRpc, rpcCallsOf } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { resetR2 } from "../../test/helpers/r2.test-utils";
import { OWN_LIST_FRESHNESS_MS } from "../../providers/freshness";
import { SourceUnavailableError } from "../../providers/types";
import {
  cancelImdbBackgroundRefresh,
  IMDB_BACKGROUND_REFRESH_CONCURRENCY,
  IMDB_BACKGROUND_REFRESH_MAX_PENDING,
  IMDB_STALE_FALLBACK_MAX_AGE_MS,
  IMDB_STALE_REVALIDATE_MAX_AGE_MS,
  isPublicImdbStaleRefreshSource,
  isWithinImdbStaleWindow,
  resetImdbStaleRefreshState,
  scheduleImdbBackgroundRefresh,
} from "../imdb-stale-refresh";
import {
  deleteCachedList,
  forgetMemoryCache,
  getCachedList,
  markCachedListStale,
  writeCachedList,
} from "../list-cache";
import { getListCatalog, ListUnavailableError } from "../lists";
import { clearPublicSourceReads } from "../public-source-reads";

const imdb = new FakeImdb();
const server = useMswServer();
const background = useBackgroundTasks();

const DEFAULT_SORT = { by: "added_at", order: "asc" } as const;

function seedImdbList(sourceRef: string) {
  const account = seedAccount();
  const listRow = seedList(account.id, {
    provider: "imdb",
    source_ref: sourceRef,
  });
  return {
    accountId: account.id,
    listId: listRow.id,
    source: { provider: "imdb" as const, sourceRef },
    list: {
      id: listRow.id,
      provider: "imdb" as const,
      sourceRef,
      sources: [],
    },
  };
}

beforeEach(() => {
  db.reset();
  resetRpc();
  resetR2();
  forgetMemoryCache();
  clearPublicSourceReads();
  resetImdbStaleRefreshState();
  imdb.reset();
  server.use(imdb.handler);
});

afterEach(async () => {
  await background.settle();
  resetImdbStaleRefreshState();
  vi.useRealTimers();
});

describe("public IMDb stale-while-revalidate helpers", () => {
  it("matches only enabled public IMDb lists and watchlists", () => {
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "imdb",
        sourceRef: "ls123456",
      }),
    ).toBe(true);
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "imdb",
        sourceRef: "ur123456",
      }),
    ).toBe(true);
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "imdb",
        sourceRef: "ur123456/ratings",
      }),
    ).toBe(false);
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "imdb",
        sourceRef: "top-250",
      }),
    ).toBe(false);
    expect(
      isPublicImdbStaleRefreshSource({
        provider: "trakt",
        sourceRef: "ls123456",
      }),
    ).toBe(false);
  });

  it("checks the stale window bounds and excludes markCachedListStale (cachedAt = 0)", () => {
    const now = Date.parse("2026-12-01T12:00:00.000Z");
    expect(isWithinImdbStaleWindow(0, OWN_LIST_FRESHNESS_MS, now)).toBe(false);
    expect(
      isWithinImdbStaleWindow(
        now - OWN_LIST_FRESHNESS_MS + 1,
        OWN_LIST_FRESHNESS_MS,
        now,
      ),
    ).toBe(false);
    expect(
      isWithinImdbStaleWindow(
        now - OWN_LIST_FRESHNESS_MS,
        OWN_LIST_FRESHNESS_MS,
        now,
      ),
    ).toBe(true);
    expect(
      isWithinImdbStaleWindow(
        now - IMDB_STALE_REVALIDATE_MAX_AGE_MS,
        OWN_LIST_FRESHNESS_MS,
        now,
      ),
    ).toBe(true);
    expect(
      isWithinImdbStaleWindow(
        now - IMDB_STALE_REVALIDATE_MAX_AGE_MS - 1,
        OWN_LIST_FRESHNESS_MS,
        now,
      ),
    ).toBe(false);
  });

  it("bounds concurrency, caps pending refreshes, coalesces per cacheKey, and supports cancellation", async () => {
    let active = 0;
    let peak = 0;
    const gates: PromiseWithResolvers<void>[] = [];
    const ran: string[] = [];

    const total =
      IMDB_BACKGROUND_REFRESH_CONCURRENCY + IMDB_BACKGROUND_REFRESH_MAX_PENDING;
    for (let i = 0; i < total; i++) {
      const gate = Promise.withResolvers<void>();
      gates.push(gate);
      const cacheKey = `list-${i}`;
      expect(
        scheduleImdbBackgroundRefresh({
          cacheKey,
          sourceRef: `ls${100000 + i}`,
          run: async () => {
            active++;
            peak = Math.max(peak, active);
            ran.push(cacheKey);
            await gate.promise;
            active--;
          },
        }),
      ).toBe(true);
    }

    expect(
      scheduleImdbBackgroundRefresh({
        cacheKey: "list-0",
        sourceRef: "ls100000",
        run: async () => {
          ran.push("duplicate");
        },
      }),
    ).toBe(true);
    expect(
      scheduleImdbBackgroundRefresh({
        cacheKey: "overflow",
        sourceRef: "ls999999",
        run: async () => {
          ran.push("overflow");
        },
      }),
    ).toBe(false);

    cancelImdbBackgroundRefresh("list-5");
    await vi.waitFor(() =>
      expect(active).toBe(IMDB_BACKGROUND_REFRESH_CONCURRENCY),
    );
    for (const gate of gates) gate.resolve();
    await background.settle();

    expect(peak).toBe(IMDB_BACKGROUND_REFRESH_CONCURRENCY);
    expect(ran).not.toContain("list-5");
    expect(ran).not.toContain("duplicate");
    expect(ran).not.toContain("overflow");
  });

  it("keeps the concurrency slot and waitUntil pending until cancelled active cleanup completes", async () => {
    const cleanupGate = Promise.withResolvers<void>();
    const revokedEntered = Promise.withResolvers<void>();
    let thirdStarted = false;
    let cleanupDone = false;

    const firstDone = Promise.withResolvers<void>();
    scheduleImdbBackgroundRefresh({
      cacheKey: "active-1",
      sourceRef: "ls111111",
      run: async () => {
        await firstDone.promise;
      },
    });
    scheduleImdbBackgroundRefresh({
      cacheKey: "active-2",
      sourceRef: "ls222222",
      run: async () => {
        throw new SourceUnavailableError("private", "private");
      },
      onRevoked: async () => {
        cancelImdbBackgroundRefresh("active-2");
        revokedEntered.resolve();
        await cleanupGate.promise;
        cleanupDone = true;
      },
    });
    scheduleImdbBackgroundRefresh({
      cacheKey: "queued-3",
      sourceRef: "ls333333",
      run: async () => {
        thirdStarted = true;
      },
    });

    await revokedEntered.promise;
    const settledBeforeCleanup = await Promise.race([
      background.settle().then(() => true),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
    ]);
    expect(settledBeforeCleanup).toBe(false);
    expect(cleanupDone).toBe(false);
    expect(thirdStarted).toBe(false);

    cleanupGate.resolve();
    firstDone.resolve();
    await background.settle();
    expect(cleanupDone).toBe(true);
    expect(thirdStarted).toBe(true);
  });
});

describe("public IMDb stale-while-revalidate lifecycle", () => {
  it("serves expired cache immediately after lightweight revalidation and refreshes in background", async () => {
    const { accountId, listId, source, list } = seedImdbList("ls9500001");
    const oldMovie = movie("tt0111161", { name: "Old Movie" });
    const newMovie = movie("tt0068646", { name: "New Movie" });

    const staleAt = new Date(Date.now() - OWN_LIST_FRESHNESS_MS - 60_000);
    await writeCachedList(listId, { metas: [oldMovie] }, staleAt, source);
    forgetMemoryCache();
    imdb.lists.set(source.sourceRef, [newMovie]);

    const served = await getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    });
    expect(served.metas.map((m) => m.id)).toEqual([oldMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(1);

    await background.settle();
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    const updated = await getCachedList(listId, source);
    expect(updated?.data.metas.map((m) => m.id)).toEqual([newMovie.id]);
  });

  it("purges the cache when revalidation confirms the list became private or was deleted", async () => {
    for (const [ref, state, expectedReason] of [
      ["ls9500002", "private", "private"],
      ["ls9500003", undefined, "not_found"],
    ] as const) {
      const { accountId, listId, source, list } = seedImdbList(ref);
      const staleAt = new Date(Date.now() - OWN_LIST_FRESHNESS_MS - 60_000);
      await writeCachedList(
        listId,
        { metas: [movie("tt0111161")] },
        staleAt,
        source,
      );
      forgetMemoryCache();
      if (state) imdb.lists.set(ref, state);

      await expect(
        getListCatalog(list, {
          accountId,
          sort: DEFAULT_SORT,
          allowConnection: false,
          policy: "catalog",
        }),
      ).rejects.toMatchObject({
        name: ListUnavailableError.name,
        reason: expectedReason,
      });
      expect(await getCachedList(listId, source)).toBeNull();
    }
  });

  it("preserves and serves the stale cache during a transient IMDb outage", async () => {
    const { accountId, listId, source, list } = seedImdbList("ls9500004");
    const cachedMovie = movie("tt0111161", { name: "Saved Movie" });
    const staleAt = new Date(Date.now() - OWN_LIST_FRESHNESS_MS - 60_000);
    await writeCachedList(listId, { metas: [cachedMovie] }, staleAt, source);
    forgetMemoryCache();

    server.use(
      http.post(
        IMDB_GRAPHQL,
        () => new HttpResponse("Unavailable", { status: 503 }),
      ),
    );

    const served = await getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    });
    expect(served.metas.map((m) => m.id)).toEqual([cachedMovie.id]);
    expect((await getCachedList(listId, source))?.data.metas[0]?.id).toBe(
      cachedMovie.id,
    );
  });

  describe("when IMDb answers the visibility check slowly", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const saved = movie("tt0111161", { name: "Saved" });
    const fresh = movie("tt0068646", { name: "Fresh" });

    async function visitWithHeldCheck(sourceRef: string, ageMs: number) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(now);
      const { accountId, listId, source, list } = seedImdbList(sourceRef);
      await writeCachedList(
        listId,
        { metas: [saved] },
        new Date(now - ageMs),
        source,
      );
      forgetMemoryCache();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          started.resolve();
          await release.promise;
          return imdb.answer(request);
        }),
      );
      let answered = false;
      const visit = getListCatalog(list, {
        accountId,
        sort: DEFAULT_SORT,
        allowConnection: false,
        policy: "catalog",
      }).finally(() => (answered = true));
      await started.promise;
      return {
        visit,
        release: release.resolve,
        isAnswered: () => answered,
        cached: () => getCachedList(listId, source),
      };
    }

    it("serves the saved copy after 2.5 s and refreshes it once access is confirmed", async () => {
      imdb.lists.set("ls9500021", [fresh]);
      const { visit, release, isAnswered, cached } = await visitWithHeldCheck(
        "ls9500021",
        OWN_LIST_FRESHNESS_MS + 60_000,
      );
      await vi.advanceTimersByTimeAsync(2_400);
      expect(isAnswered()).toBe(false);
      await vi.advanceTimersByTimeAsync(101);
      expect((await visit).metas.map((m) => m.id)).toEqual([saved.id]);

      release();
      await untilSettled(background.settle());
      expect((await cached())?.data.metas[0]?.id).toBe(fresh.id);
    });

    it("purges the saved copy when the late answer is private", async () => {
      imdb.lists.set("ls9500022", "private");
      const { visit, release, cached } = await visitWithHeldCheck(
        "ls9500022",
        OWN_LIST_FRESHNESS_MS + 60_000,
      );
      await vi.advanceTimersByTimeAsync(2_501);
      await visit;

      release();
      await untilSettled(background.settle());
      expect(await cached()).toBeNull();
    });

    it("reports no failure of a dead check after a newer visit refreshed the list", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(now);
      const { accountId, listId, source, list } = seedImdbList("ls9500024");
      await writeCachedList(
        listId,
        { metas: [saved] },
        new Date(now - OWN_LIST_FRESHNESS_MS - 60_000),
        source,
      );
      forgetMemoryCache();
      imdb.lists.set(source.sourceRef, [fresh]);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      server.use(
        http.post(
          IMDB_GRAPHQL,
          async () => {
            started.resolve();
            await release.promise;
            return new HttpResponse("Unavailable", { status: 503 });
          },
          { once: true },
        ),
      );
      const visit = () =>
        getListCatalog(list, {
          accountId,
          sort: DEFAULT_SORT,
          allowConnection: false,
          policy: "catalog",
        });

      const first = visit();
      await started.promise;
      await vi.advanceTimersByTimeAsync(2_501);
      await first;
      await untilSettled(visit());
      while (
        (await getCachedList(listId, source))?.data.metas[0]?.id !== fresh.id
      )
        await vi.advanceTimersByTimeAsync(10);

      release.resolve();
      await untilSettled(background.settle());
      expect(rpcCallsOf("record_list_refresh")).toEqual([
        expect.objectContaining({ p_failure_reason: null, p_title_count: 1 }),
      ]);
    });

    it("keeps waiting when the saved copy is over 24 hours old", async () => {
      imdb.lists.set("ls9500023", [fresh]);
      const { visit, release, isAnswered } = await visitWithHeldCheck(
        "ls9500023",
        3 * 24 * 60 * 60_000,
      );
      await vi.advanceTimersByTimeAsync(4_000);
      expect(isAnswered()).toBe(false);
      release();
      expect((await visit).metas.map((m) => m.id)).toEqual([saved.id]);
      await untilSettled(background.settle());
    });
  });

  it("serves expired 3-day-old cache immediately after confirmed public access, but refuses > 24h on uncertain access", async () => {
    const { accountId, listId, source, list } = seedImdbList("ls9500007");
    const oldMovie = movie("tt0111161", { name: "Old 3d" });
    const newMovie = movie("tt0068646", { name: "Fresh 3d" });
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60_000);

    await writeCachedList(listId, { metas: [oldMovie] }, threeDaysAgo, source);
    forgetMemoryCache();
    imdb.lists.set(source.sourceRef, [newMovie]);

    server.use(
      http.post(
        IMDB_GRAPHQL,
        () => new HttpResponse("Unavailable", { status: 503 }),
      ),
    );
    await expect(
      getListCatalog(list, {
        accountId,
        sort: DEFAULT_SORT,
        allowConnection: false,
        policy: "catalog",
      }),
    ).rejects.toMatchObject({
      name: ListUnavailableError.name,
      reason: "unavailable",
    });
    expect((await getCachedList(listId, source))?.data.metas[0]?.id).toBe(
      oldMovie.id,
    );

    server.use(imdb.handler);
    forgetMemoryCache();
    const served = await getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    });
    expect(served.metas.map((m) => m.id)).toEqual([oldMovie.id]);
    expect(imdb.requestsOf("ValidateList")).toHaveLength(1);
    await background.settle();
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    expect((await getCachedList(listId, source))?.data.metas[0]?.id).toBe(
      newMovie.id,
    );
  });

  it("refreshes synchronously past 7d and keeps the 8s catalog deadline armed while awaiting the rebuild", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    vi.setSystemTime(now);
    expect(IMDB_STALE_FALLBACK_MAX_AGE_MS).toBe(24 * 60 * 60_000);
    expect(IMDB_STALE_REVALIDATE_MAX_AGE_MS).toBe(7 * 24 * 60 * 60_000);

    const { accountId, listId, source, list } = seedImdbList("ls9500008");
    const oldMovie = movie("tt0111161", { name: "Eight Days Old" });
    const freshMovie = movie("tt0068646", { name: "Rebuilt" });
    const eightDaysAgo = new Date(
      now - IMDB_STALE_REVALIDATE_MAX_AGE_MS - 60_000,
    );
    await writeCachedList(listId, { metas: [oldMovie] }, eightDaysAgo, source);
    forgetMemoryCache();
    imdb.lists.set(source.sourceRef, [freshMovie]);

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        started.resolve();
        await release.promise;
        return imdb.answer(request);
      }),
    );

    let caught: unknown;
    const pending = getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    }).catch((error: unknown) => {
      caught = error;
    });

    await started.promise;
    await vi.advanceTimersByTimeAsync(8_001);
    await pending;
    expect(caught).toMatchObject({
      name: ListUnavailableError.name,
      queued: true,
    });

    release.resolve();
    await background.settle();
    expect((await getCachedList(listId, source))?.data.metas[0]?.id).toBe(
      freshMovie.id,
    );
  });

  it("refreshes synchronously after markCachedListStale (cachedAt = 0) or manual refresh", async () => {
    const { accountId, listId, source, list } = seedImdbList("ls9500005");
    const oldMovie: StremioMeta = movie("tt0111161", { name: "Old" });
    const freshMovie: StremioMeta = movie("tt0068646", { name: "Fresh" });
    await writeCachedList(listId, { metas: [oldMovie] }, new Date(), source);
    await markCachedListStale(listId);
    forgetMemoryCache();
    imdb.lists.set(source.sourceRef, [freshMovie]);

    const served = await getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    });
    expect(served.metas.map((m) => m.id)).toEqual([freshMovie.id]);
  });

  it("never writes back after cache deletion during a background refresh", async () => {
    const { accountId, listId, source, list } = seedImdbList("ls9500006");
    const oldMovie = movie("tt0111161", { name: "Old" });
    const newMovie = movie("tt0068646", { name: "New" });
    const staleAt = new Date(Date.now() - OWN_LIST_FRESHNESS_MS - 60_000);
    await writeCachedList(listId, { metas: [oldMovie] }, staleAt, source);
    forgetMemoryCache();
    imdb.lists.set(source.sourceRef, [newMovie]);

    const listFetchStarted = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<void>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const text = await request.clone().text();
        if (text.includes("ListPage")) {
          listFetchStarted.resolve();
          await releaseFetch.promise;
        }
        return imdb.answer(request);
      }),
    );

    const served = await getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    });
    expect(served.metas.map((m) => m.id)).toEqual([oldMovie.id]);

    await listFetchStarted.promise;
    await deleteCachedList(listId);
    releaseFetch.resolve();
    await background.settle();

    expect(await getCachedList(listId, source)).toBeNull();
  });

  it("emits complete catalog_timing classification for SWR, invalidated, shared blocking, and merged catalogs", async () => {
    const account = seedAccount();
    const list1 = seedList(account.id, {
      provider: "imdb",
      source_ref: "ls9500010",
    });
    const list2 = seedList(account.id, {
      provider: "imdb",
      source_ref: "ls9500011",
      merged_sources: [{ provider: "imdb", source_ref: "ls9500012" }],
    });
    const film = movie("tt0111161", { name: "Film" });
    imdb.lists.set("ls9500010", [film]);
    imdb.lists.set("ls9500011", [film]);
    imdb.lists.set("ls9500012", [movie("tt0068646", { name: "Film 2" })]);

    const timingEvent = z.record(z.string(), z.unknown());
    const log = vi.spyOn(console, "log");
    const lastTiming = () => {
      const entry = [...log.mock.calls]
        .reverse()
        .find(([tag]) => tag === "catalog_timing");
      return entry ? timingEvent.parse(JSON.parse(String(entry[1]))) : null;
    };
    try {
      await writeCachedList(
        list1.id,
        { metas: [film] },
        new Date(Date.now() - 3 * 24 * 60 * 60_000),
        { provider: "imdb", sourceRef: "ls9500010" },
      );
      forgetMemoryCache();
      await app.request(
        `/${account.id}/catalog/movie/wl-${list1.id}-movie.json`,
      );
      expect(lastTiming()).toMatchObject({
        mode: "first",
        result: "ok",
        cache: "expired",
        cacheDetail: "stale_served",
        ageBucket: "stale_7d",
        provider: "imdb",
        merged: false,
        shared: false,
        large: false,
      });
      await background.settle();

      await markCachedListStale(list1.id);
      forgetMemoryCache();
      await app.request(
        `/${account.id}/catalog/movie/wl-${list1.id}-movie.json`,
      );
      expect(lastTiming()).toMatchObject({
        cache: "expired",
        cacheDetail: "invalidated",
        blockingReason: "invalidated",
        shared: false,
        large: false,
      });

      await writeCachedList(
        list1.id,
        { metas: [film] },
        new Date(Date.now() - 8 * 24 * 60 * 60_000),
        { provider: "imdb", sourceRef: "ls9500010" },
      );
      forgetMemoryCache();
      clearPublicSourceReads();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          started.resolve();
          await release.promise;
          return imdb.answer(request);
        }),
      );
      const firstReq = app.request(
        `/${account.id}/catalog/movie/wl-${list1.id}-movie.json`,
      );
      await started.promise;
      const secondReq = app.request(
        `/${account.id}/catalog/movie/wl-${list1.id}-movie.json`,
      );
      await Promise.resolve();
      await Promise.resolve();
      release.resolve();
      await Promise.all([firstReq, secondReq]);
      const timingCalls = log.mock.calls
        .filter(([tag]) => tag === "catalog_timing")
        .slice(-2)
        .map((call) => timingEvent.parse(JSON.parse(String(call[1]))));
      expect(
        timingCalls.some(
          (t) =>
            t.shared === true &&
            t.blockingReason === "over_7d" &&
            t.ageBucket === "stale_over_7d",
        ),
      ).toBe(true);

      server.use(imdb.handler);
      await app.request(
        `/${account.id}/catalog/movie/wl-${list2.id}-movie.json`,
      );
      expect(lastTiming()).toMatchObject({
        result: "ok",
        cache: "cold",
        merged: true,
        provider: "imdb",
        large: false,
      });
    } finally {
      log.mockRestore();
    }
  });
});
