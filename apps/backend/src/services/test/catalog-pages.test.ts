import { afterEach, describe, it, expect, vi } from "vite-plus/test";
import app from "../../index";
import { OWN_LIST_FRESHNESS_MS } from "../../providers/freshness";
import { canPreparePage } from "../catalog-pages";
import { http, HttpResponse } from "msw";
import { z } from "zod";
import { clearPublicSourceReads } from "../public-source-reads";
import {
  getCachedList,
  getCachedListMeta,
  rememberPageMetas,
  findCachedMeta,
  readFirstPage,
  storeFirstPage,
  deleteCachedList,
} from "../list-cache";
import {
  movie,
  seedLegacyAccount,
  seedList,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import {
  FakeImdb,
  IMDB_GRAPHQL,
  imdbTitle,
} from "../../test/helpers/imdb.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
import { r2Objects, resetR2 } from "../../test/helpers/r2.test-utils";
import { metasBody, readJson } from "../../test/helpers/json";

const server = useMswServer();
const background = useBackgroundTasks();
const OWNER = "ur216216210";
afterEach(() => {
  vi.unstubAllEnvs();
  clearPublicSourceReads();
  db.reset();
  resetRpc();
  resetR2();
});
describe("selective catalog refresh", () => {
  it("never prepares private links, connected sources, Letterboxd watchlists or disabled providers", () => {
    for (const sourceRef of [
      "share/secret",
      "users/me/watchlist",
      "users/me/diary",
    ])
      expect(canPreparePage({ provider: "letterboxd", sourceRef })).toBe(false);
    expect(
      canPreparePage({ provider: "trakt", sourceRef: "me/watchlist" }),
    ).toBe(false);
    expect(
      canPreparePage({ provider: "imdb", sourceRef: "ur123/ratings" }),
    ).toBe(false);
    vi.stubEnv("DISABLED_PROVIDERS", "imdb");
    expect(canPreparePage({ provider: "imdb", sourceRef: OWNER })).toBe(false);
  });

  it.each(["local", "remote detail", "remote catalog"])(
    "ignores a page written after a list was revoked (%s)",
    async (revocation) => {
      const { id } = seedLegacyAccount(OWNER);
      const list = crypto.randomUUID();
      seedList(id, {
        id: list,
        source_ref: OWNER,
        sort_option: "added_at-asc",
      });
      const source = { provider: "imdb", sourceRef: OWNER } as const;
      const imdb = new FakeImdb();
      imdb.watchlists.set(OWNER, "private");
      server.use(imdb.handler);
      const films = Array.from({ length: 100 }, (_, i) =>
        movie(`tt${1300000 + i}`),
      );
      if (revocation === "local") await deleteCachedList(list);
      else {
        expect(await getCachedListMeta(list, source)).toBeNull();
        r2Objects.set(
          `watchlists/${list}/manifest.json`,
          JSON.stringify({
            version: 1,
            deleted: true,
            deletedAt: new Date().toISOString(),
          }),
        );
      }
      await storeFirstPage(list, source, "movie", Date.now(), films);
      rememberPageMetas(list, source, films);
      if (revocation !== "remote catalog")
        expect(
          await findCachedMeta(list, "movie", films[0].id, source),
        ).toBeNull();
      const response = await app.request(
        `/${OWNER}/catalog/movie/wl-${list}-movie.json`,
      );
      const { metas } = await readJson(response, metasBody);
      expect(imdb.requests.length).toBeGreaterThan(0);
      expect(metas.some((item) => item.id.startsWith("tt"))).toBe(false);
    },
  );

  it("keeps the saved order when Discover temporarily requests the other end", async () => {
    const { id: accountId } = seedLegacyAccount(OWNER);
    const list = crypto.randomUUID();
    seedList(accountId, {
      id: list,
      source_ref: OWNER,
      sort_option: "added_at-desc",
    });
    const source = { provider: "imdb", sourceRef: OWNER } as const;
    const imdb = new FakeImdb();
    server.use(imdb.handler);
    const films = Array.from({ length: 110 }, (_, i) =>
      movie(`tt${1200000 + i}`),
    );
    imdb.watchlists.set(OWNER, films);
    await storeFirstPage(list, source, "movie", Date.now(), films.slice(-100), {
      reverse: true,
    });
    const base = `/${OWNER}/catalog/movie/wl-${list}-movie.json`;
    const initial = await readJson(await app.request(base), metasBody);
    expect(initial.metas[0].id).toBe(films[109].id);
    expect(imdb.requests).toHaveLength(0);
    const other = await readJson(
      await app.request(base + "?genre=Date%20Added%20%28Oldest%29"),
      metasBody,
    );
    expect(other.metas[0].id).toBe(films[0].id);
    await background.settle();
    expect(
      (await readFirstPage(list, source, "movie", 60000, 0, true))?.metas.at(-1)
        ?.id,
    ).toBe(films[109].id);
  });

  it("checks access before serving a prepared page, and bypasses it for search and offsets", async () => {
    const { id: accountId } = seedLegacyAccount(OWNER);
    const list = crypto.randomUUID();
    seedList(accountId, {
      id: list,
      source_ref: OWNER,
      sort_option: "added_at-asc",
    });
    const source = { provider: "imdb", sourceRef: OWNER } as const;
    const imdb = new FakeImdb();
    server.use(imdb.handler);
    const movies = Array.from({ length: 120 }, (_, i) =>
      movie(`tt${String(i).padStart(7, "0")}`, { name: `Movie ${i}` }),
    );
    imdb.watchlists.set(OWNER, movies);
    const ids = async (suffix = ".json", key = OWNER) => {
      const res = await app.request(
        `/${key}/catalog/movie/wl-${list}-movie${suffix}`,
      );
      expect(res.status).toBe(200);
      return (await readJson(res, metasBody)).metas.map((m) => m.id);
    };
    const first = movie("tt0111161");
    await storeFirstPage(list, source, "movie", Date.now(), [first]);
    expect(await ids(".json", "sl_absent00000000000000000")).toEqual([]);
    expect(await ids()).toEqual([first.id]);
    expect(await ids("/search=Movie%20117.json")).toEqual([movies[117].id]);
    expect(await ids("/skip=100.json")).toEqual(
      movies.slice(100).map((m) => m.id),
    );
    await background.settle();
    await deleteCachedList(list);
    expect(await ids()).toEqual(movies.slice(0, 100).map((m) => m.id));
  });

  it("reuses a saved first page across instances and repairs a missing full synchronization", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.UTC(2026, 11, 16, 12, 0, 0);
      vi.setSystemTime(start);
      const { id: accountId } = seedLegacyAccount(OWNER);
      const list = crypto.randomUUID();
      seedList(accountId, {
        id: list,
        source_ref: OWNER,
        sort_option: "added_at-asc",
      });
      const source = { provider: "imdb", sourceRef: OWNER } as const;
      const movies = Array.from({ length: 550 }, (_, i) =>
        movie(`tt${2400000 + i}`),
      );
      const calls: number[] = [];
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { variables } = z
            .object({
              variables: z.object({
                first: z.number(),
                after: z.string().nullish(),
              }),
            })
            .parse(await request.json());
          const start = Number(variables.after ?? 0);
          const end = start + variables.first;
          calls.push(start);
          return HttpResponse.json({
            data: {
              predefinedList: {
                id: OWNER,
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: movies.length,
                  edges: movies
                    .slice(start, end)
                    .map((item) => ({ listItem: imdbTitle(item) })),
                  pageInfo: {
                    hasNextPage: end < movies.length,
                    endCursor: String(end),
                  },
                },
              },
            },
          });
        }),
      );
      const path = `/${OWNER}/catalog/movie/wl-${list}-movie.json`;

      const first = await readJson(await app.request(path), metasBody);
      await background.settle();
      expect(first.metas).toHaveLength(100);
      expect(calls).toEqual([0]);
      expect(
        await readFirstPage(list, source, "movie", OWN_LIST_FRESHNESS_MS, 0),
      ).not.toBeNull();

      clearPublicSourceReads();
      vi.setSystemTime(start + 2 * 60_000);
      const second = await readJson(await app.request(path), metasBody);
      await background.settle();
      expect(second.metas[0].id).toBe(first.metas[0].id);
      expect((await getCachedList(list, source))?.data.metas).toHaveLength(550);
    } finally {
      vi.useRealTimers();
    }
  });
});
