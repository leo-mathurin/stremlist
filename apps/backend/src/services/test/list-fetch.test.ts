import { z } from "zod";
import type { ListSource } from "@stremlist/shared/list-merge";
import type { ProviderId } from "@stremlist/shared/providers";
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
import {
  seedAccount,
  seedConnection,
  seedList,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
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
import { FakeTrakt, useTraktApp } from "../../test/helpers/trakt.test-utils";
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

vi.spyOn(listCache, "getCachedList");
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

const MOVIE: StremioMeta = {
  id: "tt0111161",
  type: "movie",
  name: "The Shawshank Redemption",
  poster: null,
  posterShape: "poster",
  genres: [],
  description: "",
};

function meta(id: string, overrides: Partial<StremioMeta> = {}) {
  const value: StremioMeta = {
    ...MOVIE,
    id,
    name: `Title ${id}`,
    ...overrides,
  };
  return value;
}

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
  it.each([
    ["ls123456789", "asc"],
    ["ls123456789", "desc"],
    ["ur123456789", "asc"],
    ["ur123456789", "desc"],
  ] as const)(
    "resumes %s in %s order at the IMDb cursor and keeps partial pages out of a full read",
    async (sourceRef, order) => {
      const ids = Array.from({ length: 5 }, (_, i) => `tt${1300001 + i}`);
      const cursors: (string | null)[] = [];
      const field = sourceRef.startsWith("ls") ? "list" : "predefinedList";
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { variables } = z
            .object({
              variables: z.object({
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
          cursors.push(variables.after);
          const offset = variables.after === null ? 0 : Number(variables.after);
          const page = (variables.sort ? ids.toReversed() : ids).slice(
            offset,
            offset + 2,
          );
          const end = offset + page.length;
          return HttpResponse.json({
            data: {
              [field]: {
                id: sourceRef,
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: ids.length,
                  edges: page.map((id) => ({ listItem: imdbTitle(meta(id)) })),
                  pageInfo: {
                    hasNextPage: end < ids.length,
                    endCursor: String(end),
                  },
                },
              },
            },
          });
        }),
      );
      const expected = order === "desc" ? ids.toReversed() : ids;
      const prefix = (limit: number) =>
        readList(
          config({
            sourceRef,
            sort: { by: "added_at", order },
            prefix: { type: "movie", limit },
          }),
        );
      expect((await prefix(2)).metas.map((item) => item.id)).toEqual(
        expected.slice(0, 2),
      );
      expect(cursors).toEqual([null]);
      expect(cache.get(LIST_ID)).toBeNull();
      expect((await prefix(4)).metas.map((item) => item.id)).toEqual(
        expected.slice(0, 4),
      );
      expect(cursors).toEqual([null, "2"]);
      expect((await prefix(6)).metas.map((item) => item.id)).toEqual(expected);
      expect(cursors).toEqual([null, "2", "4"]);
      expect(cache.get(LIST_ID)?.data.metas.map((item) => item.id)).toEqual(
        ids,
      );
      expect(
        (await readList(config({ sourceRef, policy: "manual" }))).metas.map(
          (item) => item.id,
        ),
      ).toEqual(ids);
      expect(cursors).toEqual([null, "2", "4", null, "2", "4"]);
    },
  );

  it("keeps concurrent directions independent and counts visible movies across mixed pages", async () => {
    const sourceRef = "ls88332211";
    const titles = Array.from({ length: 10 }, (_, i) =>
      meta(`tt${1300000 + i}`, { type: i % 2 ? "series" : "movie" }),
    );
    const directions: boolean[] = [];
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { variables } = z
          .object({
            variables: z.object({
              after: z.string().nullable(),
              sort: z.unknown().optional(),
            }),
          })
          .parse(await request.json());
        const reverse = !!variables.sort;
        directions.push(reverse);
        const offset = Number(variables.after);
        const page = (reverse ? titles.toReversed() : titles).slice(
          offset,
          offset + 3,
        );
        return HttpResponse.json({
          data: {
            list: {
              id: sourceRef,
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: titles.length,
                edges: page.map((item) => ({ listItem: imdbTitle(item) })),
                pageInfo: {
                  hasNextPage: offset + 3 < titles.length,
                  endCursor: String(offset + 3),
                },
              },
            },
          },
        });
      }),
    );
    const first = (order: "asc" | "desc") =>
      readList(
        config({
          sourceRef,
          sort: { by: "added_at", order },
          prefix: { type: "movie", limit: 2 },
        }),
      );
    const [asc, desc] = await Promise.all([first("asc"), first("desc")]);
    expect(asc.metas.map((m) => m.id)).toEqual([titles[0].id, titles[2].id]);
    expect(desc.metas.map((m) => m.id)).toEqual([titles[8].id, titles[6].id]);
    expect(directions.filter(Boolean)).toHaveLength(2);
    expect(directions).toHaveLength(3);
    expect(cache.get(LIST_ID)).toBeNull();
  });

  it.each(["capped", "unsupported"])(
    "falls back to the canonical list for %s reverse reads",
    async (mode) => {
      const sourceRef = "ls88332212";
      const ids = ["tt1111111", "tt2222222", "tt3333333"];
      const directions: boolean[] = [];
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { variables } = z
            .object({ variables: z.object({ sort: z.unknown().optional() }) })
            .parse(await request.json());
          const reverse = !!variables.sort;
          directions.push(reverse);
          if (reverse && mode === "unsupported")
            return new HttpResponse(null, { status: 400 });
          return HttpResponse.json({
            data: {
              list: {
                id: sourceRef,
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: reverse ? 18000 : ids.length,
                  edges: (reverse ? ["tt9999999"] : ids).map((id) => ({
                    listItem: imdbTitle(meta(id)),
                  })),
                  pageInfo: { hasNextPage: reverse, endCursor: "3" },
                },
              },
            },
          });
        }),
      );
      const result = await readList(
        config({
          sourceRef,
          sort: { by: "added_at", order: "desc" },
          prefix: { type: "movie", limit: 1 },
        }),
      );
      expect(result.metas.map((m) => m.id)).toEqual([ids[2]]);
      expect(directions).toEqual([true, false]);
    },
  );

  it("stops at the requested movie after duplicate IDs and series, without publishing an incomplete catalog", async () => {
    const url = `${LETTERBOXD}/leo/list/weekend/`;
    const source = {
      provider: "letterboxd",
      sourceRef: "users/leo/lists/weekend",
    } as const;
    const ids = [
      "tt1000001",
      "tt1000002",
      "tt1000001",
      "tt1000003",
      "tt1000004",
    ];
    ids.forEach((id, index) => wikidata.link("P6127", `film:${index + 1}`, id));
    serveTitles(ids);
    imdb.titles.set(ids[1], meta(ids[1], { type: "series" }));
    letterboxd.serve(url, letterboxdPage([1, 2], "/leo/list/weekend/page/2/"));
    letterboxd.serve(
      `${url}page/2/`,
      letterboxdPage([2, 3, 4], "/leo/list/weekend/page/3/"),
    );
    letterboxd.serve(`${url}page/3/`, letterboxdPage([5]));
    const request = config({ ...source, prefix: { type: "movie", limit: 2 } });
    const [page, same] = await Promise.all([
      readList(request),
      readList(request),
    ]);
    expect(page.metas.map((item) => item.id)).toEqual([ids[0], ids[3]]);
    expect(page).toEqual(same);
    expect(letterboxd.urls).toEqual([url, `${url}page/2/`]);
    expect(cache.get(LIST_ID)).toBeNull();
    expect(listCache.writeCachedList).not.toHaveBeenCalled();
    expect(
      await listCache.findCachedMeta(LIST_ID, "movie", ids[0], source),
    ).toMatchObject({ id: ids[0] });
    expect(
      await listCache.findCachedMeta(LIST_ID, "movie", ids[0], {
        ...source,
        sourceRef: "users/other/lists/weekend",
      }),
    ).toBeNull();
    const last = await readList({
      ...request,
      prefix: { type: "movie", limit: 4 },
    });
    expect(last.metas.map((item) => item.id)).toEqual([ids[0], ids[3], ids[4]]);
    expect(cache.get(LIST_ID)?.data.metas.map((item) => item.id)).toEqual([
      ids[0],
      ids[1],
      ids[3],
      ids[4],
    ]);
    expect(listCache.writeCachedList).toHaveBeenCalledTimes(1);
    expect(
      (
        await readList({ ...request, sort: { by: "added_at", order: "desc" } })
      ).metas.map((item) => item.id),
    ).toEqual([ids[4], ids[3]]);
  });

  it("does not apply the page limit to a global sort, manual refresh or prewarm", async () => {
    const ordered = [
      meta("tt1100001", { name: "B" }),
      meta("tt1100002", { name: "C" }),
      meta("tt1100003", { name: "A" }),
    ];
    imdb.lists.set(SOURCE_REF, ordered);
    const request = config({ prefix: { type: "movie", limit: 1 } });
    expect(
      (
        await readList({ ...request, sort: { by: "title", order: "asc" } })
      ).metas.map((item) => item.name),
    ).toEqual(["A", "B", "C"]);
    for (const policy of ["manual", "prewarm"] as const) {
      cache.delete(LIST_ID);
      const refreshed = await readList({ ...request, policy });
      expect(refreshed.metas).toHaveLength(3);
      expect(cache.get(LIST_ID)?.data.metas).toHaveLength(3);
    }
  });

  it("does not cut a watchlist before restoring its canonical order", async () => {
    const url = `${LETTERBOXD}/leo/watchlist/`;
    const ids = ["tt1200001", "tt1200002", "tt1200003"];
    ids.forEach((id, index) => wikidata.link("P6127", `film:${index + 1}`, id));
    serveTitles(ids);
    letterboxd.serve(url, letterboxdPage([1, 2], "/leo/watchlist/page/2/"));
    letterboxd.serve(`${url}page/2/`, letterboxdPage([3]));
    const first = await readList(
      config({
        provider: "letterboxd",
        sourceRef: "users/leo/watchlist",
        prefix: { type: "movie", limit: 1 },
      }),
    );
    expect(first.metas.map((item) => item.id)).toEqual([ids[2]]);
    expect(titleBatches()).toEqual([[ids[2]]]);
    expect(cache.get(LIST_ID)).toBeNull();
  });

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
  it("publishes a complete list once when Stremio opens both types at the same time", async () => {
    const series = meta("tt1100004", { type: "series" });
    imdb.lists.set(SOURCE_REF, [MOVIE, series]);
    const [movies, shows] = await Promise.all([
      readList(config({ prefix: { type: "movie", limit: 100 } })),
      readList(config({ prefix: { type: "series", limit: 100 } })),
    ]);
    expect(movies.metas.map((item) => item.id)).toEqual([MOVIE.id]);
    expect(shows.metas.map((item) => item.id)).toEqual([series.id]);
    expect(listCache.writeCachedList).toHaveBeenCalledTimes(1);
    expect(cache.get(LIST_ID)?.data.metas).toHaveLength(2);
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
    await expect(readList(other)).rejects.toMatchObject(refusal);
    expect(imdb.requestsOf("ListPage")).toHaveLength(4);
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
      "Title tt0000002",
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

  it("answers `needs_connection` when a private Account has no Connection", async () => {
    const account = seedAccount();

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
    ).resolves.toEqual({ metas: [MOVIE] });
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

  r2Puts.count = 0;
  r2Deletes.count = 0;
  await readList(config());
  await background.settle();
  expect(r2Puts.count).toBe(3);
  expect(r2Deletes.count).toBe(0);

  vi.setSystemTime(origin + 15 * 60_000);
  listCache.forgetMemoryCache();
  r2Puts.count = 0;
  r2Deletes.count = 0;
  await readList(config());
  await background.settle();
  expect(r2Puts.count).toBe(1);
  expect(r2Deletes.count).toBe(0);

  imdb.lists.set(SOURCE_REF, [movieA, movieB]);
  vi.setSystemTime(origin + 30 * 60_000);
  listCache.forgetMemoryCache();
  r2Puts.count = 0;
  r2Deletes.count = 0;
  await readList(config());
  await background.settle();
  expect(r2Puts.count).toBe(3);
  expect(r2Deletes.count).toBe(0);

  imdb.lists.set(SOURCE_REF, [movieA, movieB, movieC]);
  vi.setSystemTime(origin + 45 * 60_000);
  listCache.forgetMemoryCache();
  r2Puts.count = 0;
  r2Deletes.count = 0;
  await readList(config());
  await background.settle();
  expect(r2Puts.count).toBe(3);
  expect(r2Deletes.count).toBe(1);

  const generations = [...r2Objects.keys()].filter((key) =>
    key.startsWith(`watchlists/${LIST_ID}/generations/`),
  );
  expect(generations).toHaveLength(2);
});

it("bypasses prepared sorted pages for merged lists and falls back to merging all sources", async () => {
  const sourceA = { provider: "imdb" as const, sourceRef: "ls111111111" };
  const sourceB = { provider: "imdb" as const, sourceRef: "ls222222222" };
  imdb.lists.set(sourceA.sourceRef, [
    meta("tt0000001", { name: "Zebra", imdbRating: "6.0" }),
  ]);
  imdb.lists.set(sourceB.sourceRef, [
    meta("tt0000002", { name: "Alpha", imdbRating: "9.0" }),
  ]);

  const result = await readList(
    config({
      provider: sourceA.provider,
      sourceRef: sourceA.sourceRef,
      mergedSources: [sourceA, sourceB],
      sort: { by: "title", order: "asc" },
      prefix: { type: "movie", limit: 100 },
    }),
  );
  expect(result.metas.map((item) => item.name)).toEqual(["Alpha", "Zebra"]);
});
