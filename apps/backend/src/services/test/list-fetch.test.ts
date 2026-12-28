import { z } from "zod";
import type { ListSource } from "@stremlist/shared/list-merge";
import type { ProviderId } from "@stremlist/shared/providers";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import { setImmediate as nextLoopTurn } from "node:timers/promises";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import {
  movie as meta,
  seedAccount,
  seedConnection,
  seedList,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc, rpcCallsOf } from "../../test/helpers/mock-supabase";
import {
  FakeImdb,
  IMDB_GRAPHQL,
  imdbTitle,
} from "../../test/helpers/imdb.test-utils";
import {
  FakeLetterboxd,
  LETTERBOXD,
  letterboxdPage,
} from "../../test/helpers/letterboxd.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  r2Deletes,
  r2Objects,
  r2Puts,
  resetR2,
} from "../../test/helpers/r2.test-utils";
import {
  FakeSensCritique,
  senscritiqueProduct,
} from "../../test/helpers/senscritique.test-utils";
import {
  FakeSimkl,
  simklPageOf,
  useSimklApp,
} from "../../test/helpers/simkl.test-utils";
import {
  FakeTrakt,
  traktItems,
  useTraktApp,
} from "../../test/helpers/trakt.test-utils";
import { FakeWikidata } from "../../test/helpers/wikidata.test-utils";
import { encryptSecret } from "../../lib/crypto";
import { currentReadPriority } from "../../providers/read-priority";
import { clearTrendingReads } from "../../providers/simkl/trending";
import { traktProvider } from "../../providers/trakt";
import { readCatalogSource } from "../public-source-reads";
import { TRAKT_API, TRAKT_AUTH } from "../../providers/trakt/api";
import * as listCache from "../list-cache";
import { forgetHistorySyncMarks } from "../title-history";
import type { ListRead } from "../lists";
import {
  getListCatalog,
  providerContext,
  ListUnavailableError,
  disconnectProvider,
} from "../lists";

const LIST_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_LIST_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE_REF = "ls123456789";
const TRENDING = "movies/week_100.json";
const WATCHLIST = "/users/leo/watchlist";

const imdb = new FakeImdb();
const trakt = new FakeTrakt();
const simkl = new FakeSimkl();
const senscritique = new FakeSensCritique();
const wikidata = new FakeWikidata();
const letterboxd = new FakeLetterboxd();
const server = useMswServer();
const background = useBackgroundTasks();

const cacheLookups = vi.spyOn(listCache, "getCachedList");
vi.spyOn(listCache, "writeCachedList");

function imdbDown() {
  server.use(
    http.post(IMDB_GRAPHQL, () => new HttpResponse(null, { status: 503 })),
  );
}

function titleBatches() {
  return imdb.requestsOf("TitlesById").map(({ variables }) => variables.ids);
}

function serveTitles(ids: string[]) {
  for (const id of ids) imdb.titles.set(id, meta(id));
}

function serveTrakt(path: string, metas: StremioMeta[]) {
  trakt.serve(path, metas);
  for (const item of metas) imdb.titles.set(item.id, item);
}

const MOVIE = meta("tt0111161", { name: "The Shawshank Redemption" });

interface TestRead extends ListRead {
  listId: string;
  provider: ProviderId;
  sourceRef: string;
  mergedSources?: ListSource[];
}

function readList({
  listId,
  provider,
  sourceRef,
  mergedSources,
  ...read
}: TestRead) {
  return getListCatalog(
    { id: listId, provider, sourceRef, mergedSources },
    read,
  );
}

function config(overrides: Partial<TestRead> = {}) {
  const read: TestRead = {
    accountId: "sl_0000000000000000000000",
    listId: LIST_ID,
    provider: "imdb",
    sourceRef: SOURCE_REF,
    sort: { by: "added_at", order: "asc" },
    allowConnection: false,
    policy: "catalog",
    ...overrides,
  };
  return read;
}

function revokedLetterboxdShare(path: string) {
  letterboxd.fail(`${LETTERBOXD}/${path}/`, 404);
  return `share/${encryptSecret(path)}`;
}

let clock = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  clock += 60 * 60_000;
  vi.setSystemTime(clock);
  vi.clearAllMocks();
  vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
  vi.stubEnv("TMDB_API_KEY", "");
  useTraktApp();
  useSimklApp();
  useTestEncryptionKey();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  clearTrendingReads();
  imdb.reset();
  trakt.reset();
  simkl.reset();
  senscritique.reset();
  wikidata.reset();
  letterboxd.reset();
  server.use(
    imdb.handler,
    trakt.handler,
    ...simkl.handlers,
    senscritique.handler,
    wikidata.handler,
    ...letterboxd.handlers,
  );
});

afterEach(() => {
  clock = Date.now();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("getListCatalog", () => {
  it.each(["catalog", "prewarm"] as const)(
    "manual refresh waits for a pending %s write and then revalidates",
    async (policy) => {
      const blocked = Promise.withResolvers<void>();
      const writing = Promise.withResolvers<void>();
      const release = () => {
        blocked.resolve();
      };
      cache.beforeWrite = () => {
        cache.beforeWrite = null;
        writing.resolve();
        return blocked.promise;
      };
      const fresh = meta("tt0068646");
      serveTitles([MOVIE.id, fresh.id]);
      simkl.trending.set(TRENDING, [MOVIE]);
      const request = config({
        provider: "simkl",
        sourceRef: "trending/movies",
        policy,
      });
      const earlier = readList(request);
      await writing.promise;
      simkl.trending.set(TRENDING, [fresh]);
      const manual = readList({ ...request, policy: "manual" });
      try {
        expect(simkl.requestsOf(TRENDING)).toHaveLength(1);
      } finally {
        release();
      }
      await earlier;
      expect((await manual).metas.map((item) => item.id)).toEqual([fresh.id]);
      expect(simkl.requestsOf(TRENDING)).toHaveLength(2);
      const cached = await listCache.getCachedList(LIST_ID, {
        provider: "simkl",
        sourceRef: "trending/movies",
      });
      expect(cached?.data.metas.map((item) => item.id)).toEqual([fresh.id]);
    },
  );
  it("a manual refresh reads a Letterboxd list past its fresh page cache", async () => {
    const fresh = meta("tt0068646");
    serveTitles([MOVIE.id, fresh.id]);
    wikidata.link("P6127", "film-1", MOVIE.id);
    wikidata.link("P6127", "film-2", fresh.id);
    const watchlist = `${LETTERBOXD}/leo/watchlist/`;
    letterboxd.serve(watchlist, letterboxdPage([1]));
    const request = config({
      provider: "letterboxd",
      sourceRef: "users/leo/watchlist",
    });
    const ids = async (read: TestRead) =>
      (await readList(read)).metas.map((item) => item.id);
    expect(await ids(request)).toEqual([MOVIE.id]);
    letterboxd.serve(watchlist, letterboxdPage([2]));
    cache.delete(LIST_ID);
    vi.setSystemTime(Date.now() + 60_000);

    expect(await ids(request)).toEqual([MOVIE.id]);
    expect(letterboxd.urls).toEqual([watchlist]);

    expect(await ids({ ...request, policy: "manual" })).toEqual([fresh.id]);
    expect(letterboxd.urls).toEqual([watchlist, watchlist]);
    expect(cache.get(LIST_ID)?.data.metas.map((item) => item.id)).toEqual([
      fresh.id,
    ]);
  });
  it("coalesces concurrent cache misses for the same Source list", async () => {
    imdb.lists.set(SOURCE_REF, [MOVIE]);
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        requested.resolve();
        await release.promise;
        return imdb.answer(request);
      }),
    );

    const first = readList(config());
    const second = readList(config());

    try {
      await requested.promise;
      expect(listCache.getCachedList).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
    }

    await expect(Promise.all([first, second])).resolves.toEqual([
      { metas: [MOVIE] },
      { metas: [MOVIE] },
    ]);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    expect(listCache.writeCachedList).toHaveBeenCalledOnce();
  });

  describe("a request that joins a running refresh after the Connection changed", () => {
    const PRIVATE_PATH = "/users/me/watchlist";
    const LATER = meta("tt0000002");

    function seedPrivateRead() {
      serveTrakt(PRIVATE_PATH, [MOVIE]);
      const account = seedAccount();
      seedConnection(account.id, "trakt", { accessToken: "leo-token" });
      return config({
        accountId: account.id,
        provider: "trakt",
        sourceRef: "me/watchlist",
        allowConnection: true,
      });
    }

    function disconnect() {
      db.tables.connections = [];
    }

    function connectOther({ accountId }: TestRead) {
      disconnect();
      seedConnection(accountId, "trakt", {
        username: "sam",
        accessToken: "sam-token",
      });
      serveTrakt(PRIVATE_PATH, [LATER]);
    }

    async function join(read: TestRead) {
      const lookups = cacheLookups.mock.settledResults;
      const before = lookups.length;
      const second = Promise.allSettled([readList(read)]);
      while (lookups.at(before)?.type !== "fulfilled") await nextLoopTurn();
      await nextLoopTurn();
      return { second };
    }

    function tokens() {
      return trakt.requestsOf(PRIVATE_PATH).map(({ token }) => token);
    }

    async function joinDuringSave(change: (read: TestRead) => void) {
      const read = seedPrivateRead();
      const joined = Promise.withResolvers<Awaited<ReturnType<typeof join>>>();
      r2Puts.before = async () => {
        r2Puts.before = null;
        change(read);
        joined.resolve(await join(read));
      };
      const first = await readList(read);
      return { first, second: await (await joined.promise).second };
    }

    it("never gets the private Titles after a disconnect", async () => {
      const { first, second } = await joinDuringSave(disconnect);

      expect(first.metas.map(({ id }) => id)).toEqual([MOVIE.id]);
      expect(second).toMatchObject([
        { status: "rejected", reason: { reason: "needs_connection" } },
      ]);
    });

    it("gets the Titles of the new Provider user after a reconnect", async () => {
      const { second } = await joinDuringSave(connectOther);

      expect(second).toMatchObject([
        { status: "fulfilled", value: { metas: [{ id: LATER.id }] } },
      ]);
      expect(tokens()).toEqual(["leo-token", "sam-token"]);
    });

    it("reads again when the reconnect makes the joined refresh fail", async () => {
      const read = seedPrivateRead();
      const joined = Promise.withResolvers<Awaited<ReturnType<typeof join>>>();
      server.use(
        http.get(
          TRAKT_API + PRIVATE_PATH,
          async ({ request }) => {
            const answer = await trakt.answer(request);
            connectOther(read);
            joined.resolve(await join(read));
            return answer;
          },
          { once: true },
        ),
      );

      await expect(readList(read)).rejects.toMatchObject({
        reason: "needs_connection",
      });
      expect(await (await joined.promise).second).toMatchObject([
        { status: "fulfilled", value: { metas: [{ id: LATER.id }] } },
      ]);
      expect(tokens()).toEqual(["leo-token", "sam-token"]);
    });

    it("never gets the saved Titles while the new Provider user is slow", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(clock);
      const read = seedPrivateRead();
      seedList(read.accountId, {
        id: LIST_ID,
        provider: "trakt",
        source_ref: "me/watchlist",
      });
      cache.seed(LIST_ID, [MOVIE], new Date(clock - 2 * 60 * 60_000));
      const joined = Promise.withResolvers<Awaited<ReturnType<typeof join>>>();
      let reads = 0;
      server.use(
        http.get(TRAKT_API + PRIVATE_PATH, async ({ request }) => {
          reads += 1;
          const answer = await trakt.answer(request);
          if (reads === 1) {
            joined.resolve(await join(read));
            connectOther(read);
          } else {
            vi.advanceTimersByTime(1_000);
            await nextLoopTurn();
          }
          return answer;
        }),
      );

      await expect(readList(read)).rejects.toMatchObject({
        reason: "needs_connection",
      });
      expect(await (await joined.promise).second).toEqual([
        { status: "fulfilled", value: { metas: [LATER] } },
      ]);
      expect(tokens()).toEqual(["leo-token", "sam-token"]);
    });

    it("never mixes the Titles of two Provider users in one read", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(clock);
      const read = seedPrivateRead();
      disconnect();
      seedConnection(read.accountId, "trakt", {
        accessToken: "leo-token",
        expiresAt: new Date(clock + 11 * 60_000),
      });
      const joined = Promise.withResolvers<Awaited<ReturnType<typeof join>>>();
      server.use(
        http.get(
          TRAKT_API + PRIVATE_PATH,
          async ({ request }) => {
            await trakt.answer(request);
            vi.setSystemTime(clock + 2 * 60_000);
            connectOther(read);
            joined.resolve(await join(read));
            return HttpResponse.json(traktItems([MOVIE]), {
              headers: { "X-Pagination-Page-Count": "2" },
            });
          },
          { once: true },
        ),
      );

      await expect(readList(read)).rejects.toMatchObject({
        reason: "needs_connection",
      });
      expect(await (await joined.promise).second).toMatchObject([
        { status: "fulfilled", value: { metas: [{ id: LATER.id }] } },
      ]);
      expect(tokens()).toEqual(["leo-token", "sam-token"]);
      expect(rpcCallsOf("record_list_refresh")).toEqual([]);
    });

    it("never reads the rest of a friend's list without a Connection", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(clock);
      const read = { ...seedPrivateRead(), sourceRef: "users/leo/watchlist" };
      serveTrakt(WATCHLIST, [MOVIE]);
      disconnect();
      seedConnection(read.accountId, "trakt", {
        accessToken: "leo-token",
        expiresAt: new Date(clock + 11 * 60_000),
      });
      server.use(
        http.get(TRAKT_API + WATCHLIST, async ({ request }) => {
          await trakt.answer(request);
          vi.setSystemTime(clock + 2 * 60_000);
          connectOther(read);
          return HttpResponse.json(traktItems([MOVIE]), {
            headers: { "X-Pagination-Page-Count": "2" },
          });
        }),
      );

      await expect(readList(read)).rejects.toMatchObject({
        reason: "needs_connection",
      });
      expect(trakt.requestsOf(WATCHLIST).map(({ token }) => token)).toEqual([
        "leo-token",
      ]);
    });

    it("shares the refresh while the Connection stays the same", async () => {
      const { second } = await joinDuringSave(() => undefined);

      expect(second).toMatchObject([
        { status: "fulfilled", value: { metas: [{ id: MOVIE.id }] } },
      ]);
      expect(tokens()).toEqual(["leo-token"]);
    });
  });

  it("shares a public IMDb read across Lists and keeps the original freshness deadline", async () => {
    imdb.lists.set(SOURCE_REF, [MOVIE]);
    const start = Date.now();
    const [first, second] = await Promise.all([
      readList(config({ policy: "prewarm" })),
      readList(config({ listId: OTHER_LIST_ID, allowConnection: true })),
    ]);
    expect(first.metas).toEqual(second.metas);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    vi.setSystemTime(start + 5 * 60_000);
    cache.delete(OTHER_LIST_ID);
    await readList(config({ listId: OTHER_LIST_ID }));
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    vi.setSystemTime(start + 10 * 60_000 + 5_000);
    await readList(config({ listId: OTHER_LIST_ID }));
    await background.settle();
    expect(imdb.requestsOf("ListPage")).toHaveLength(2);
  });

  it("reuses an IMDb privacy refusal until expiry or a manual refresh", async () => {
    imdb.lists.set(SOURCE_REF, "private");
    const request = config();
    const other = config({ listId: OTHER_LIST_ID });
    const refusal = { reason: "private" };
    await expect(readList(request)).rejects.toMatchObject(refusal);
    await expect(readList(other)).rejects.toMatchObject(refusal);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await expect(readList(request)).rejects.toMatchObject(refusal);
    imdb.lists.set(SOURCE_REF, [MOVIE]);
    const manual = await readList({ ...request, policy: "manual" });
    expect(manual.metas).toEqual([MOVIE]);
    expect(imdb.requestsOf("ListPage")).toHaveLength(3);
    imdb.lists.set(SOURCE_REF, "private");
    await expect(
      readList({ ...other, policy: "prewarm" }),
    ).rejects.toMatchObject(refusal);
    expect(imdb.requestsOf("ListPage")).toHaveLength(4);
    await expect(readList(other)).rejects.toMatchObject(refusal);
    expect(imdb.requestsOf("ListPage")).toHaveLength(5);
  });

  it("retries an IMDb read after a temporary failure", async () => {
    imdbDown();
    await expect(readList(config())).rejects.toThrow();
    server.use(imdb.handler);
    imdb.lists.set(SOURCE_REF, [MOVIE]);
    expect((await readList(config())).metas).toEqual([MOVIE]);
  });

  it.each([
    ["trakt", "trending"],
    ["simkl", "trending/movies"],
    ["simkl", "trending/movies/genre/horror"],
  ] as const)(
    "reads %s %s without a Connection lookup",
    async (provider, sourceRef) => {
      db.tableErrors.set("connections", "ECONNRESET");
      await expect(
        providerContext({ provider, sourceRef }, seedAccount().id),
      ).resolves.toEqual({ connection: null });
    },
  );

  it("does not retry a shared Trakt outage through either account's Connection", async () => {
    const source = {
      provider: "trakt",
      sourceRef: "users/friend/watchlist",
    } as const;
    const path = "/" + source.sourceRef;
    trakt.fail(path, 503);
    const contexts = await Promise.all(
      [seedAccount(), seedAccount()].map(({ id }) => {
        seedConnection(id, "trakt");
        return providerContext(source, id);
      }),
    );
    const results = await Promise.allSettled(
      contexts.map((ctx) =>
        readCatalogSource(traktProvider, source.sourceRef, ctx),
      ),
    );
    expect(results.map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(trakt.requestsOf(path).map(({ token }) => token)).toEqual([null]);
  });

  it("keeps a private Trakt fallback local to the account that can read it", async () => {
    const friendWatchlistPath = "/users/friend/watchlist";
    serveTrakt(friendWatchlistPath, [MOVIE]);
    const tokens: (string | null)[] = [];
    server.use(
      http.get(TRAKT_API + friendWatchlistPath, ({ request }) => {
        const token = request.headers.get("authorization");
        tokens.push(token);
        return token === "Bearer friend-access"
          ? trakt.answer(request)
          : new HttpResponse(null, { status: 401 });
      }),
    );
    const account = seedAccount();
    seedConnection(account.id, "trakt", { accessToken: "friend-access" });
    const read = config({
      provider: "trakt",
      sourceRef: friendWatchlistPath.slice(1),
      allowConnection: true,
      accountId: account.id,
    });
    expect((await readList(read)).metas.map(({ id }) => id)).toEqual([
      MOVIE.id,
    ]);
    await expect(
      readList({ ...read, accountId: seedAccount().id, listId: OTHER_LIST_ID }),
    ).rejects.toMatchObject({ reason: "private" });
    expect(tokens).toEqual([null, "Bearer friend-access", null]);
  });

  it("reads a Trakt list that Trakt cuts for visitors in full through the account's Connection", async () => {
    const path = "/users/friend/watchlist";
    const metas = Array.from({ length: 30 }, (_, index) =>
      meta(`tt${String(index + 1).padStart(7, "0")}`),
    );
    serveTrakt(path, metas);
    trakt.visitorDepth = 25;
    const account = seedAccount();
    seedConnection(account.id, "trakt", { accessToken: "friend-access" });
    const read = config({
      provider: "trakt",
      sourceRef: path.slice(1),
      allowConnection: true,
      accountId: account.id,
    });

    expect((await readList(read)).metas).toHaveLength(30);
    expect(
      (
        await readList({
          ...read,
          accountId: seedAccount().id,
          listId: OTHER_LIST_ID,
        })
      ).metas,
    ).toHaveLength(25);
    expect(trakt.requestsOf(path).map(({ token }) => token)).toEqual([
      null,
      "friend-access",
    ]);
  });

  it("does not count a Trakt read cut for visitors as a complete one", async () => {
    serveTrakt("/users/friend/watchlist", [MOVIE, meta("tt0000002")]);
    trakt.visitorDepth = 1;

    await expect(
      readCatalogSource(traktProvider, "users/friend/watchlist", {
        connection: null,
      }),
    ).resolves.toMatchObject({ complete: false, visitorCapped: true });
  });

  it("does not share a read between a Connection request and a public one", async () => {
    serveTrakt(WATCHLIST, [MOVIE]);
    const account = seedAccount();
    seedConnection(account.id, "trakt", { accessToken: "leo-token" });
    const base = config({
      accountId: account.id,
      provider: "trakt",
      sourceRef: "users/leo/watchlist",
    });

    await Promise.all([
      readList({ ...base, allowConnection: true }),
      readList({ ...base, allowConnection: false }),
    ]);

    const tokens = trakt.requestsOf(WATCHLIST).map((read) => read.token);
    expect(tokens).toHaveLength(2);
    expect(tokens).toEqual(expect.arrayContaining([null, "leo-token"]));
  });

  it("serves a fresh non-empty cache without reading the Provider", async () => {
    cache.seed(LIST_ID, [MOVIE]);

    await expect(readList(config())).resolves.toEqual({
      metas: [MOVIE],
    });
    expect(imdb.requests).toEqual([]);
  });

  it("reads the Provider again once the cache is older than its freshness", async () => {
    cache.seed(LIST_ID, [MOVIE], new Date(Date.now() - 2 * 60 * 60_000));
    imdb.lists.set(SOURCE_REF, [meta("tt0000002")]);

    const result = await readList(config());

    expect(result.metas.map((item) => item.id)).toEqual([MOVIE.id]);
    await background.settle();
    expect(cache.get(LIST_ID)?.data.metas.map((item) => item.id)).toEqual([
      "tt0000002",
    ]);
  });

  it("reads in the background when a stale cache can be served meanwhile", async () => {
    const priorities: string[] = [];
    imdb.lists.set(SOURCE_REF, [meta("tt0000002")]);
    server.use(
      http.post(IMDB_GRAPHQL, ({ request }) => {
        priorities.push(currentReadPriority());
        return imdb.answer(request);
      }),
    );
    await readList(config());
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    await readList(config());

    await background.settle();
    expect(priorities).toEqual(["interactive", "interactive", "background"]);
  });

  describe("with an expired copy of a list outside the public IMDb rules", () => {
    const HOUR = 60 * 60_000;
    const NEW = meta("tt0000002");

    function traktRead(age: number, { slow = true } = {}) {
      const account = seedAccount();
      seedConnection(account.id, "trakt", { accessToken: "leo-token" });
      seedList(account.id, {
        id: LIST_ID,
        provider: "trakt",
        source_ref: "me/watchlist",
      });
      cache.seed(
        LIST_ID,
        [MOVIE],
        age === Infinity ? new Date(0) : new Date(Date.now() - age),
      );
      serveTrakt("/users/me/watchlist", [NEW]);
      const answer = Promise.withResolvers<void>();
      if (!slow) answer.resolve();
      server.use(
        http.get(`${TRAKT_API}/users/me/watchlist`, async ({ request }) => {
          await answer.promise;
          return trakt.answer(request);
        }),
      );
      const read = () =>
        readList(
          config({
            accountId: account.id,
            provider: "trakt",
            sourceRef: "me/watchlist",
            allowConnection: true,
          }),
        );
      return { read, answer };
    }

    it("serves the copy when the refresh is slow, and the new Titles next time", async () => {
      const { read, answer } = traktRead(2 * HOUR);

      await expect(read()).resolves.toEqual({ metas: [MOVIE], stale: true });

      answer.resolve();
      await background.settle();
      await expect(read()).resolves.toEqual({ metas: [NEW] });
      expect(trakt.requestsOf("/users/me/watchlist")).toHaveLength(1);
    });

    it("serves the new Titles at once when the refresh is quick", async () => {
      const { read } = traktRead(2 * HOUR, { slow: false });

      await expect(read()).resolves.toEqual({ metas: [NEW] });
    });

    it.each([
      ["older than 7 days", 8 * 24 * HOUR],
      ["changed by an Action", Infinity],
    ])("waits for the refresh of a copy %s", async (_, age) => {
      const { read, answer } = traktRead(age);
      setTimeout(answer.resolve, 600);

      await expect(read()).resolves.toEqual({ metas: [NEW] });
    });

    it("stops serving the copy once the Provider refuses the Connection", async () => {
      const { read, answer } = traktRead(2 * HOUR);
      trakt.fail("/users/me/watchlist", 401);

      await expect(read()).resolves.toEqual({ metas: [MOVIE], stale: true });

      answer.resolve();
      await background.settle();
      expect(cache.get(LIST_ID)?.cachedAt.getTime()).toBe(0);
      await expect(read()).rejects.toMatchObject({
        reason: "needs_connection",
      });
    });

    it("keeps the new copy fresh when a refresh of the replaced account ends late", async () => {
      const { read, answer } = traktRead(2 * HOUR);
      await expect(read()).resolves.toEqual({ metas: [MOVIE], stale: true });

      const [{ account_id }] = db.getTable("connections");
      db.tables.connections = [];
      seedConnection(String(account_id), "trakt", { username: "sam" });
      cache.seed(LIST_ID, [NEW]);
      answer.resolve();
      await background.settle();

      expect(cache.get(LIST_ID)?.cachedAt.getTime()).toBeGreaterThan(0);
      await expect(read()).resolves.toEqual({ metas: [NEW] });
      expect(trakt.requestsOf("/users/me/watchlist")).toHaveLength(1);
    });

    it("keeps serving the copy without a long wait while the Provider is down", async () => {
      const { read, answer } = traktRead(2 * HOUR);
      trakt.fail("/users/me/watchlist", 503);

      await read();
      answer.resolve();
      await background.settle();
      await expect(read()).resolves.toMatchObject({ metas: [MOVIE] });
      expect(cache.get(LIST_ID)?.cachedAt.getTime()).toBeGreaterThan(0);
    });
  });

  describe("with an empty list read through a Connection", () => {
    const PATH = "/users/me/watchlist";
    const MINUTE = 60_000;

    function connectedRead(sourceRef = "me/watchlist") {
      const account = seedAccount();
      seedConnection(account.id, "trakt", { accessToken: "leo-token" });
      seedList(account.id, {
        id: LIST_ID,
        provider: "trakt",
        source_ref: sourceRef,
      });
      return () =>
        readList(
          config({
            accountId: account.id,
            provider: "trakt",
            sourceRef,
            allowConnection: true,
          }),
        );
    }

    it("asks the Provider once in 10 minutes", async () => {
      const read = connectedRead();
      serveTrakt(PATH, []);

      await read();
      vi.setSystemTime(Date.now() + 9 * MINUTE);
      await expect(read()).resolves.toEqual({ metas: [] });
      expect(trakt.requestsOf(PATH)).toHaveLength(1);
    });

    it.each([
      ["me/watchlist", PATH],
      ["users/friend/watchlist", "/users/friend/watchlist"],
    ])(
      "waits for the new Titles of %s after 10 minutes",
      async (sourceRef, path) => {
        const read = connectedRead(sourceRef);
        cache.seed(LIST_ID, [], new Date(Date.now() - 11 * MINUTE), {
          provider: "trakt",
          sourceRef,
        });
        serveTrakt(path, [MOVIE]);
        server.use(
          http.get(TRAKT_API + path, async ({ request }) => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            return trakt.answer(request);
          }),
        );

        await expect(read()).resolves.toEqual({ metas: [MOVIE] });
      },
    );

    it("reports a failed read instead of the old empty copy", async () => {
      const read = connectedRead();
      cache.seed(LIST_ID, [], new Date(Date.now() - 11 * MINUTE), {
        provider: "trakt",
        sourceRef: "me/watchlist",
      });
      trakt.fail(PATH, 503);

      await expect(read()).rejects.toThrow();
    });

    it("reads again when the Provider has entries that did not become Titles", async () => {
      const read = connectedRead();
      trakt.serveItems(PATH, [
        { type: "movie", movie: { title: "Unknown", ids: {} } },
      ]);

      await expect(read()).resolves.toEqual({ metas: [] });
      await read();
      expect(trakt.requestsOf(PATH)).toHaveLength(2);
    });
  });

  it("reads the new Source list of an edited List, even with a fresh cache", async () => {
    cache.seed(LIST_ID, [MOVIE], new Date(), {
      provider: "imdb",
      sourceRef: "ls111111111",
    });
    imdb.lists.set(SOURCE_REF, [meta("tt0000002")]);

    const result = await readList(config());

    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    expect(result.metas.map((item) => item.id)).toEqual(["tt0000002"]);
    await expect(readList(config())).resolves.toEqual(result);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
  });

  it("does not fall back on the cache of the previous Source list", async () => {
    cache.seed(LIST_ID, [MOVIE], new Date(), {
      provider: "imdb",
      sourceRef: "ls111111111",
    });
    imdbDown();

    await expect(readList(config())).rejects.toBeInstanceOf(
      ListUnavailableError,
    );
  });

  it("does not share a read between two Source lists of the same List", async () => {
    imdb.lists.set("ls111111111", [meta("tt1")]);
    imdb.lists.set(SOURCE_REF, [meta("tt2")]);

    const [before, after] = await Promise.all([
      readList(config({ sourceRef: "ls111111111" })),
      readList(config()),
    ]);

    expect(before.metas.map((item) => item.id)).toEqual(["tt1"]);
    expect(after.metas.map((item) => item.id)).toEqual(["tt2"]);
  });

  it("updates last_fetched_at after a Provider read unless asked not to", async () => {
    const account = seedAccount({ last_fetched_at: new Date(0).toISOString() });
    imdb.lists.set(SOURCE_REF, [MOVIE]);

    await readList(config({ accountId: account.id }));

    expect(db.getTable("accounts")[0].last_fetched_at).not.toBe(
      new Date(0).toISOString(),
    );
  });
});

describe("Provider pipeline: resolve, enrich, cache", () => {
  it("keeps the previous catalog when a metadata outage leaves a refresh incomplete", async () => {
    const source = config({
      provider: "trakt",
      sourceRef: "users/leo/watchlist",
      policy: "manual",
    });
    serveTrakt(WATCHLIST, [MOVIE]);
    await readList(source);
    expect(listCache.writeCachedList).toHaveBeenCalledOnce();
    serveTrakt(WATCHLIST, [MOVIE, meta("tt0011223")]);
    imdbDown();
    server.use(
      http.get(
        "https://v3-cinemeta.strem.io/meta/*",
        () => new HttpResponse(null, { status: 503 }),
      ),
    );
    await expect(readList(source)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(listCache.writeCachedList).toHaveBeenCalledOnce();
    const cached = await listCache.getCachedList(LIST_ID);
    expect(cached?.data.metas.map((title) => title.id)).toEqual([MOVIE.id]);
  });

  it("refreshes metadata after seven days despite daily catalog refreshes", async () => {
    const origin = Date.now();
    const id = "tt8800001";
    serveTrakt(WATCHLIST, [meta(id)]);
    imdb.titles.set(id, meta(id, { imdbRating: "7.5" }));
    const source = config({
      provider: "trakt",
      sourceRef: "users/leo/watchlist",
      policy: "manual",
    });
    await readList(source);
    for (let day = 1; day < 7; day++) {
      vi.setSystemTime(origin + day * 24 * 60 * 60_000);
      expect((await readList(source)).metas[0].imdbRating).toBe("7.5");
    }
    expect(titleBatches()).toHaveLength(1);
    vi.setSystemTime(origin + 7 * 24 * 60 * 60_000);
    imdb.titles.set(id, meta(id, { imdbRating: "8.5" }));
    const refreshed = await readList(source);
    expect(refreshed.metas[0].imdbRating).toBe("8.5");
    expect(titleBatches()).toHaveLength(2);
    expect(refreshed.metas[0]).not.toHaveProperty("enrichedAt");
  });

  it("resolves and enriches the entries of an adapter that only returns IDs", async () => {
    vi.stubEnv("TMDB_API_KEY", "tmdb-key");
    const lookups: string[] = [];
    server.use(
      http.get(
        "https://api.themoviedb.org/3/movie/:id/external_ids",
        ({ params }) => {
          const tmdbId = String(params.id);
          lookups.push(tmdbId);
          return HttpResponse.json({
            imdb_id: tmdbId === "550" ? "tt0137523" : null,
          });
        },
      ),
    );
    trakt.serveItems(WATCHLIST, [
      { type: "movie", movie: { ids: { imdb: "tt0000001" } } },
      { type: "movie", movie: { ids: { trakt: 550, tmdb: 550 } } },
      { type: "movie", movie: { ids: { trakt: 999, tmdb: 999 } } },
      { type: "movie", movie: { ids: { imdb: "tt0000001" } } },
    ]);
    serveTitles(["tt0000001", "tt0137523"]);

    const result = await readList(
      config({ provider: "trakt", sourceRef: "users/leo/watchlist" }),
    );

    expect(result.metas.map((item) => item.id)).toEqual([
      "tt0000001",
      "tt0137523",
    ]);
    expect(lookups.sort()).toEqual(["550", "999"]);
    expect(titleBatches()).toEqual([["tt0000001", "tt0137523"]]);
    expect(db.getTable("title_id_map")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          namespace: "trakt-movie",
          external_id: "550",
          imdb_id: "tt0137523",
        }),
        expect.objectContaining({
          namespace: "trakt-movie",
          external_id: "999",
          imdb_id: null,
        }),
      ]),
    );
    expect(cache.get(LIST_ID)?.data.metas).toHaveLength(2);
  });

  it("asks for a new read soon when the resolver left entries untried", async () => {
    const products = Array.from({ length: 350 }, (_, index) =>
      senscritiqueProduct(5000 + index),
    );
    const imdbIds = products.map(
      (product) => `tt${String(product.id).padStart(7, "0")}`,
    );
    senscritique.collections.set("leo:WISH:movie", products);
    products.forEach((product, index) => {
      wikidata.link("P10100", String(product.id), imdbIds[index]);
    });
    serveTitles(imdbIds);

    await readList(
      config({ provider: "senscritique", sourceRef: "users/leo/wishes" }),
    );

    const storedAt = cache.get(LIST_ID)?.cachedAt.getTime() ?? 0;
    const staleIn = storedAt + 6 * 60 * 60_000 - Date.now();
    expect(staleIn).toBeGreaterThan(60_000);
    expect(staleIn).toBeLessThanOrEqual(2 * 60_000);
    expect(cache.get(LIST_ID)?.data.metas).toHaveLength(300);
  });

  it("reuses metadata from the previous cache generation", async () => {
    const cachedAt = new Date(Date.now() - 7 * 60 * 60_000);
    cache.seed(
      LIST_ID,
      [
        {
          ...meta("tt0000001", { name: "Cached" }),
          enrichedAt: cachedAt.toISOString(),
        },
      ],
      cachedAt,
    );
    trakt.serve(WATCHLIST, [meta("tt0000001"), meta("tt0000002")]);
    serveTitles(["tt0000001", "tt0000002"]);

    const result = await readList(
      config({ provider: "trakt", sourceRef: "users/leo/watchlist" }),
    );

    expect(result.metas.map((item) => item.name)).toEqual([
      "Cached",
      "Movie tt0000002",
    ]);
    expect(titleBatches()).toEqual([["tt0000002"]]);
  });

  it("links each item back to its page on the Provider, once", async () => {
    const [first, second] = [meta("tt0000001"), meta("tt0000002")];
    const url = simklPageOf(first);
    const cachedAt = new Date(Date.now() - 7 * 60 * 60_000);
    cache.seed(
      LIST_ID,
      [
        {
          ...meta("tt0000001", {
            description: `A banker.\n\nMore on Simkl: ${url}`,
          }),
          enrichedAt: cachedAt.toISOString(),
        },
      ],
      cachedAt,
    );
    simkl.trending.set(TRENDING, [first, second]);
    trakt.serve(WATCHLIST, [meta("tt0000003")]);
    serveTitles(["tt0000001", "tt0000002", "tt0000003"]);

    const linked = await readList(
      config({ provider: "simkl", sourceRef: "trending/movies" }),
    );
    const unlinked = await readList(
      config({
        listId: OTHER_LIST_ID,
        provider: "trakt",
        sourceRef: "users/leo/watchlist",
      }),
    );

    expect(
      [...linked.metas, ...unlinked.metas].map((item) => item.description),
    ).toEqual([
      `A banker.\n\nMore on Simkl: ${url}`,
      `More on Simkl: ${simklPageOf(second)}`,
      "",
    ]);
  });

  it("answers `disabled` when the Provider is turned off and nothing is cached", async () => {
    serveTrakt(WATCHLIST, [MOVIE]);
    vi.stubEnv("DISABLED_PROVIDERS", "trakt");

    const error = await readList(
      config({ provider: "trakt", sourceRef: "users/leo/watchlist" }),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ListUnavailableError);
    expect(error).toMatchObject({ reason: "disabled", provider: "trakt" });
    expect(trakt.requests).toEqual([]);
  });

  it("answers `needs_connection` for a Connection list read through a Legacy alias", async () => {
    serveTrakt("/users/me/watchlist", [MOVIE]);
    const account = seedAccount();
    seedConnection(account.id, "trakt");

    const error = await readList(
      config({
        accountId: account.id,
        provider: "trakt",
        sourceRef: "me/watchlist",
        allowConnection: false,
      }),
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ reason: "needs_connection" });
    expect(trakt.requests).toEqual([]);
  });

  it("does not serve the cache of a List whose Connection is gone", async () => {
    const account = seedAccount();
    cache.seed(LIST_ID, [MOVIE], new Date(Date.now() - 2 * 60 * 60_000));

    const error = await readList(
      config({
        accountId: account.id,
        provider: "simkl",
        sourceRef: "me/plantowatch",
        allowConnection: true,
      }),
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ reason: "needs_connection" });
  });

  it("does not serve the cache of a Letterboxd list that the Provider no longer shows", async () => {
    const share = revokedLetterboxdShare("alice/list/secret");
    cache.seed(LIST_ID, [MOVIE], new Date(Date.now() - 7 * 60 * 60_000));

    const error = await readList(
      config({ provider: "letterboxd", sourceRef: share, policy: "prewarm" }),
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ reason: "not_found" });
    expect(letterboxd.urls).toEqual([`${LETTERBOXD}/alice/list/secret/`]);
    expect(cache.get(LIST_ID)).toBeNull();
  });

  it("a manual refresh on a revoked Letterboxd list drops the fresh cache so Titles cannot return", async () => {
    const share = revokedLetterboxdShare("alice/list/secret");
    cache.seed(LIST_ID, [MOVIE], new Date());

    await expect(
      readList(
        config({
          provider: "letterboxd",
          sourceRef: share,
          policy: "manual",
        }),
      ),
    ).rejects.toMatchObject({ reason: "not_found" });
    expect(cache.get(LIST_ID)).toBeNull();

    await expect(
      readList(config({ provider: "letterboxd", sourceRef: share })),
    ).rejects.toMatchObject({ reason: "not_found" });
  });

  it("keeps serving the cache of a Letterboxd list on a transient failure", async () => {
    letterboxd.serveAll(
      () => new HttpResponse("Letterboxd is down", { status: 503 }),
    );
    cache.seed(LIST_ID, [MOVIE], new Date(Date.now() - 7 * 60 * 60_000));

    await expect(
      readList(
        config({
          provider: "letterboxd",
          sourceRef: "users/leo/lists/x",
          policy: "prewarm",
        }),
      ),
    ).resolves.toEqual({ metas: [MOVIE], stale: true });
    expect(letterboxd.urls).not.toEqual([]);
  });

  it("reports an honest failure when asked not to fall back on the cache", async () => {
    cache.seed(LIST_ID, [MOVIE], new Date(0));
    imdbDown();

    await expect(readList(config({ policy: "manual" }))).rejects.toMatchObject({
      reason: "unavailable",
    });
    await expect(readList(config())).resolves.toEqual({
      metas: [MOVIE],
      stale: true,
    });
  });
});

it("rejects a read that finishes after its Connection was disconnected", async () => {
  const account = seedAccount();
  seedConnection(account.id, "trakt");
  seedList(account.id, {
    id: LIST_ID,
    provider: "trakt",
    source_ref: "me/watchlist",
  });
  serveTrakt("/users/me/watchlist", [MOVIE]);
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  server.use(
    http.get(`${TRAKT_API}/users/me/watchlist`, async ({ request }) => {
      began.resolve();
      await finish.promise;
      return trakt.answer(request);
    }),
    http.post(
      `${TRAKT_AUTH}/oauth/revoke`,
      () => new HttpResponse(null, { status: 200 }),
    ),
  );
  const read = config({
    accountId: account.id,
    provider: "trakt",
    sourceRef: "me/watchlist",
    allowConnection: true,
  });
  const pending = readList(read);
  pending.catch(() => {});
  try {
    await began.promise;
    await disconnectProvider(account.id, "trakt");
  } finally {
    finish.resolve();
  }
  await expect(pending).rejects.toMatchObject({
    reason: "needs_connection",
  });
  expect(cache.get(LIST_ID)).toBeNull();
  await expect(readList(read)).rejects.toMatchObject({
    reason: "needs_connection",
  });
});

it("limits R2 PutObject and DeleteObject calls across unchanged and changed IMDb refreshes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const origin = Date.parse("2026-10-01T00:00:00.000Z");
  vi.setSystemTime(origin);
  forgetHistorySyncMarks();

  const movieA = meta("tt0111161", { name: "The Shawshank Redemption" });
  const movieB = meta("tt0068646", { name: "The Godfather" });
  const movieC = meta("tt0071562", { name: "The Godfather Part II" });
  imdb.lists.set(SOURCE_REF, [movieA]);

  const openAt = async (minutes: number) => {
    vi.setSystemTime(origin + minutes * 60_000);
    listCache.forgetMemoryCache();
    r2Puts.count = 0;
    r2Deletes.count = 0;
    await readList(config());
    await background.settle();
    return { puts: r2Puts.count, deletes: r2Deletes.count };
  };

  expect(await openAt(0)).toEqual({ puts: 3, deletes: 0 });
  expect(await openAt(15)).toEqual({ puts: 1, deletes: 0 });

  imdb.lists.set(SOURCE_REF, [movieA, movieB]);
  expect(await openAt(30)).toEqual({ puts: 3, deletes: 0 });

  imdb.lists.set(SOURCE_REF, [movieA, movieB, movieC]);
  expect(await openAt(45)).toEqual({ puts: 3, deletes: 1 });

  const generations = [...r2Objects.keys()].filter((key) =>
    key.startsWith(`watchlists/${LIST_ID}/generations/`),
  );
  expect(generations).toHaveLength(2);
});

function serveImdbPages(items: StremioMeta[], { rejectReverse = false } = {}) {
  const calls: { first: number; reverse: boolean }[] = [];
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const { variables } = z
        .object({
          variables: z.object({
            first: z.number(),
            after: z.string().nullable(),
            sort: z
              .object({
                by: z.literal("LIST_ORDER"),
                order: z.literal("DESC"),
              })
              .optional(),
          }),
        })
        .parse(await request.json());
      const reverse = Boolean(variables.sort);
      calls.push({ first: variables.first, reverse });
      if (reverse && rejectReverse) {
        return HttpResponse.json({
          errors: [
            {
              message: "Unsupported sort",
              extensions: { code: "BAD_USER_INPUT" },
            },
          ],
        });
      }
      const offset = Number(variables.after ?? 0);
      const ordered = reverse ? items.toReversed() : items;
      const page = ordered.slice(offset, offset + variables.first);
      const end = offset + page.length;
      const hasNextPage = end < items.length;
      return HttpResponse.json({
        data: {
          list: {
            id: SOURCE_REF,
            visibility: { id: "PUBLIC" },
            titleListItemSearch: {
              total: items.length,
              pageInfo: {
                hasNextPage,
                endCursor: hasNextPage ? String(end) : null,
              },
              edges: page.map((item) => ({ listItem: imdbTitle(item) })),
            },
          },
        },
      });
    }),
  );
  return calls;
}

describe("early first-page response and large IMDb prefix", () => {
  it("returns early before R2 publication finishes and serves meta immediately, without resurrecting a deleted list", async () => {
    imdb.lists.set(SOURCE_REF, [MOVIE]);
    const writeGate = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    cache.beforeWrite = async (listId) => {
      if (listId === LIST_ID) {
        writeStarted.resolve();
        await writeGate.promise;
      }
    };

    let deferredDone: Promise<void> | undefined;
    let wasDeferred = false;
    const result = await readList(
      config({
        earlyPage: { type: "movie", reverse: false },
        onPublishing: (done, deferred) => {
          deferredDone = done;
          wasDeferred = deferred;
        },
      }),
    );

    expect(wasDeferred).toBe(true);
    expect(result.metas.map((item) => item.id)).toEqual([MOVIE.id]);
    expect(
      await listCache.findCachedMeta(LIST_ID, "movie", MOVIE.id, {
        provider: "imdb",
        sourceRef: SOURCE_REF,
      }),
    ).toEqual(MOVIE);

    await writeStarted.promise;
    cache.beforeWrite = null;
    await listCache.deleteCachedList(LIST_ID);
    writeGate.resolve();
    await deferredDone;
    expect(cache.get(LIST_ID)).toBeNull();
  });

  it.each([
    ["movie", "asc"],
    ["movie", "desc"],
    ["mixed", "asc"],
    ["mixed", "desc"],
  ] as const)(
    "serves page 1 of a large cold %s IMDb list in added_at-%s from a single 400-item GraphQL read and syncs the rest in background",
    async (type, order) => {
      const total = 450;
      const items = Array.from({ length: total }, (_, i) =>
        meta(`tt${2000000 + i}`, {
          type: type === "mixed" && i % 2 === 1 ? "series" : "movie",
          name: `Title ${i}`,
        }),
      );
      const calls = serveImdbPages(items);

      const first = await readList(
        config({
          sort: { by: "added_at", order },
          earlyPage: { type, reverse: order === "desc" },
        }),
      );
      expect(calls).toEqual([{ first: 400, reverse: order === "desc" }]);
      const expected = order === "desc" ? items.toReversed() : items;
      expect(first.metas.slice(0, 100).map((item) => item.id)).toEqual(
        expected.slice(0, 100).map((item) => item.id),
      );
      expect(
        await listCache.findCachedMeta(
          LIST_ID,
          expected[0].type,
          expected[0].id,
          {
            provider: "imdb",
            sourceRef: SOURCE_REF,
          },
        ),
      ).toMatchObject({ id: expected[0].id });

      await background.settle();
      expect(cache.get(LIST_ID)?.data.metas).toHaveLength(total);
    },
  );

  it("falls back to a full read when IMDb rejects reverse first-page sort or the first 400 items lack 100 of the requested type", async () => {
    const total = 450;
    const items = Array.from({ length: total }, (_, i) =>
      meta(`tt${3000000 + i}`, {
        type: i >= 410 ? "series" : "movie",
        name: `Title ${i}`,
      }),
    );
    const calls = serveImdbPages(items, { rejectReverse: true });

    const descResult = await readList(
      config({
        sort: { by: "added_at", order: "desc" },
        earlyPage: { type: "movie", reverse: true },
      }),
    );
    expect(calls.filter((call) => call.reverse)).toHaveLength(1);
    expect(descResult.metas).toHaveLength(total);
    expect(descResult.metas[0].id).toBe(items[total - 1].id);

    cache.delete(LIST_ID);
    listCache.forgetMemoryCache();
    const seriesResult = await readList(
      config({
        sort: { by: "added_at", order: "asc" },
        earlyPage: { type: "series", reverse: false },
      }),
    );
    expect(seriesResult.metas.filter((m) => m.type === "series")).toHaveLength(
      40,
    );
  });
});
