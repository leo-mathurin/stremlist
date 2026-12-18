import type { TitleType } from "@stremlist/shared/constants";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import app from "../../index";
import { imdbProvider } from "../../providers/imdb";
import {
  currentReadPriority,
  withReadPriority,
} from "../../providers/read-priority";
import type { ConnectionAccess, SourceEntry } from "../../providers/types";
import {
  movie,
  seedLegacyAccount,
  seedList,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { IMDB_GRAPHQL, imdbTitle } from "../../test/helpers/imdb.test-utils";
import { metasBody, readJson } from "../../test/helpers/json";
import { db } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { resetR2 } from "../../test/helpers/r2.test-utils";
import {
  MAX_CONCURRENT_PREFETCHES,
  MAX_PREFETCHES_PER_SOURCE,
  MAX_QUEUED_PREFETCHES,
  PREFETCH_FAILURE_COOLDOWN_MS,
  PREFETCH_PAGE_SIZE,
  needsNextPagePrefetch,
  scheduleNextPagePrefetch,
} from "../public-source-prefetch";
import {
  clearPublicSourceReads,
  readCatalogSource,
} from "../public-source-reads";

const server = useMswServer();
const background = useBackgroundTasks();

const OWNER = "ur777000111";
const LIST_REF = "ls777000222";

const graphqlRequestSchema = z.object({
  operationName: z.string(),
  variables: z.object({
    urConst: z.string().optional(),
    listId: z.string().optional(),
    first: z.number(),
    after: z.string().nullable().optional(),
    sort: z
      .object({ by: z.literal("LIST_ORDER"), order: z.literal("DESC") })
      .optional(),
  }),
});

interface RecordedPageCall {
  operationName: string;
  id: string;
  first: number;
  after: string | null;
  reverse: boolean;
  priority: string;
}

interface PagedSourceConfig {
  pages: StremioMeta[][];
  total?: number;
  onPage?: (
    call: RecordedPageCall,
    pageIndex: number,
  ) => Promise<Response | undefined> | Response | undefined;
}

function makeTitles(
  count: number,
  prefix: number,
  type: TitleType = "movie",
  genres: string[] = ["Drama"],
) {
  return Array.from({ length: count }, (_, i) =>
    movie(`tt${String(prefix + i).padStart(7, "0")}`, {
      type,
      name: `${type === "series" ? "Series" : "Movie"} ${prefix + i}`,
      genres,
    }),
  );
}

function servePagedImdb(sources: Map<string, PagedSourceConfig>) {
  const calls: RecordedPageCall[] = [];
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const { operationName, variables } = graphqlRequestSchema.parse(
        await request.json(),
      );
      const id = variables.listId ?? variables.urConst ?? "";
      const after = variables.after ?? null;
      const reverse = Boolean(variables.sort);
      const call: RecordedPageCall = {
        operationName,
        id,
        first: variables.first,
        after,
        reverse,
        priority: currentReadPriority(),
      };
      calls.push(call);
      const source = sources.get(id);
      if (!source) {
        return HttpResponse.json({
          data:
            operationName === "ListPage"
              ? { list: null }
              : { predefinedList: null },
        });
      }
      const pageIndex = after === null ? 0 : Number(after);
      const custom = await source.onPage?.(call, pageIndex);
      if (custom) return custom;

      const allItems = source.pages.flat();
      const ordered = reverse ? allItems.toReversed() : allItems;
      const offset = source.pages
        .slice(0, pageIndex)
        .reduce((sum, batch) => sum + batch.length, 0);
      const batchSize = source.pages[pageIndex]?.length ?? 0;
      const slice = ordered.slice(offset, offset + batchSize);
      const hasNextPage = pageIndex + 1 < source.pages.length;
      const payload = {
        id,
        visibility: { id: "PUBLIC" },
        titleListItemSearch: {
          total: source.total ?? ordered.length,
          edges: slice.map((meta) => ({ listItem: imdbTitle(meta) })),
          pageInfo: {
            hasNextPage,
            endCursor: hasNextPage ? String(pageIndex + 1) : null,
          },
        },
      };
      return HttpResponse.json({
        data:
          operationName === "ListPage"
            ? { list: payload }
            : { predefinedList: payload },
      });
    }),
  );
  return calls;
}

function seedCatalogRoute(options: {
  sourceRef: string;
  sortOption?: "added_at-asc" | "added_at-desc";
  accountId?: string;
}) {
  const accountId = options.accountId ?? seedLegacyAccount(OWNER).id;
  const listId = crypto.randomUUID();
  seedList(accountId, {
    id: listId,
    provider: "imdb",
    source_ref: options.sourceRef,
    sort_option: options.sortOption ?? "added_at-asc",
  });
  return { accountId, listId };
}

async function fetchCatalogPage(listId: string, type: TitleType, extra = "") {
  const suffix = extra ? `/${extra}.json` : ".json";
  const res = await app.request(
    `/${OWNER}/catalog/${type}/wl-${listId}-${type}${suffix}`,
  );
  expect(res.status).toBe(200);
  return (await readJson(res, metasBody)).metas.map((item) => item.id);
}

function makePrefix(type: TitleType, limit: number, reverse?: boolean) {
  return {
    ...(reverse ? { reverse } : {}),
    type,
    limit,
    minimum: limit,
    async accept(entries: SourceEntry[]) {
      let matching = 0;
      for (const entry of entries) {
        if (entry.meta?.type === type) matching++;
      }
      if (matching < limit) {
        this.minimum = entries.length + 1;
        return false;
      }
      return true;
    },
  };
}

afterEach(() => {
  clearPublicSourceReads();
  vi.unstubAllEnvs();
  db.reset();
  resetR2();
});

describe("public IMDb next-page prefetch", () => {
  it("evaluates prefix sufficiency strictly by title type and positive skip threshold", () => {
    const entries: SourceEntry[] = [
      ...makeTitles(250, 1000000, "movie").map((meta) => ({
        imdbId: meta.id,
        meta,
      })),
      ...makeTitles(50, 2000000, "series").map((meta) => ({
        imdbId: meta.id,
        meta,
      })),
    ];
    expect(needsNextPagePrefetch(entries, "movie", PREFETCH_PAGE_SIZE)).toBe(
      false,
    );
    expect(needsNextPagePrefetch(entries, "movie", 150)).toBe(false);
    expect(needsNextPagePrefetch(entries, "movie", 200)).toBe(true);
    expect(needsNextPagePrefetch(entries, "series", 100)).toBe(false);
    expect(needsNextPagePrefetch(entries, "series", 101)).toBe(true);
    expect(needsNextPagePrefetch(entries, undefined, 200)).toBe(false);
    expect(needsNextPagePrefetch(entries, "movie", undefined)).toBe(false);
  });

  it("never prefetches on the first page or when the loaded prefix already covers the next page", async () => {
    const { listId } = seedCatalogRoute({
      sourceRef: LIST_REF,
      sortOption: "added_at-asc",
    });
    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");
    const calls = servePagedImdb(
      new Map([[LIST_REF, { pages: [page0, page1, page2] }]]),
    );

    expect(await fetchCatalogPage(listId, "movie")).toEqual(
      page0.slice(0, 100).map((item) => item.id),
    );
    await background.settle();
    expect(calls.map((c) => c.after)).toEqual([null]);

    expect(await fetchCatalogPage(listId, "movie", "skip=100")).toEqual(
      page0.slice(100, 200).map((item) => item.id),
    );
    await background.settle();
    expect(calls.map((c) => c.after)).toEqual([null]);

    expect(await fetchCatalogPage(listId, "movie", "skip=200")).toEqual(
      page0.slice(200, 300).map((item) => item.id),
    );
    await background.settle();
    expect(calls.map((c) => c.after)).toEqual([null]);
  });

  it("prefetches only the next provider batch in the background without blocking, preserving order in both directions", async () => {
    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");
    const page1Started = Promise.withResolvers<void>();
    const releasePage1 = Promise.withResolvers<void>();

    const ascRoute = seedCatalogRoute({
      sourceRef: LIST_REF,
      sortOption: "added_at-asc",
    });
    const descRoute = seedCatalogRoute({
      accountId: ascRoute.accountId,
      sourceRef: OWNER,
      sortOption: "added_at-desc",
    });

    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [
          LIST_REF,
          {
            pages: [page0, page1, page2],
            onPage: async (_call, index) => {
              if (index === 1) {
                page1Started.resolve();
                await releasePage1.promise;
              }
              return undefined;
            },
          },
        ],
        [OWNER, { pages: [page0, page1, page2] }],
      ]),
    );

    try {
      const ascPage4 = await fetchCatalogPage(
        ascRoute.listId,
        "movie",
        "skip=300",
      );
      expect(ascPage4).toEqual(page0.slice(300, 400).map((item) => item.id));
      await page1Started.promise;
    } finally {
      releasePage1.resolve();
    }
    await background.settle();

    const ascCalls = calls.filter((c) => c.id === LIST_REF);
    expect(ascCalls.map((c) => [c.after, c.reverse, c.priority])).toEqual([
      [null, false, "interactive"],
      ["1", false, "background"],
    ]);

    const ascPage5 = await fetchCatalogPage(
      ascRoute.listId,
      "movie",
      "skip=400",
    );
    expect(ascPage5).toEqual(page1.slice(0, 100).map((item) => item.id));
    await background.settle();
    expect(calls.filter((c) => c.id === LIST_REF)).toHaveLength(2);

    const allDesc = [...page0, ...page1, ...page2].toReversed();
    const descPage4 = await fetchCatalogPage(
      descRoute.listId,
      "movie",
      "skip=300",
    );
    expect(descPage4).toEqual(allDesc.slice(300, 400).map((item) => item.id));
    await background.settle();

    const descCalls = calls.filter((c) => c.id === OWNER);
    expect(descCalls.map((c) => [c.after, c.reverse, c.priority])).toEqual([
      [null, true, "interactive"],
      ["1", true, "background"],
    ]);

    const descPage5 = await fetchCatalogPage(
      descRoute.listId,
      "movie",
      "skip=400",
    );
    expect(descPage5).toEqual(allDesc.slice(400, 500).map((item) => item.id));
    await background.settle();
    expect(calls.filter((c) => c.id === OWNER)).toHaveLength(2);
  });

  it("deduplicates concurrent prefetches and shares an in-flight batch with the next interactive request", async () => {
    const { listId } = seedCatalogRoute({
      sourceRef: LIST_REF,
      sortOption: "added_at-asc",
    });
    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");
    const page1Started = Promise.withResolvers<void>();
    const releasePage1 = Promise.withResolvers<void>();

    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [
          LIST_REF,
          {
            pages: [page0, page1, page2],
            onPage: async (_call, index) => {
              if (index === 1) {
                page1Started.resolve();
                await releasePage1.promise;
              }
              return undefined;
            },
          },
        ],
      ]),
    );

    try {
      await fetchCatalogPage(listId, "movie", "skip=300");
      await page1Started.promise;

      await fetchCatalogPage(listId, "movie", "skip=300");
      const interactivePage5 = fetchCatalogPage(listId, "movie", "skip=400");
      releasePage1.resolve();
      expect(await interactivePage5).toEqual(
        page1.slice(0, 100).map((item) => item.id),
      );
    } finally {
      releasePage1.resolve();
    }
    await background.settle();

    expect(calls.map((c) => c.after)).toEqual([null, "1"]);

    await fetchCatalogPage(listId, "movie", "skip=300");
    await background.settle();
    expect(calls.map((c) => c.after)).toEqual([null, "1"]);
  });

  it("prefetches the next batch for minority types in mixed lists in both directions without prefetching on page 1", async () => {
    const pages = [
      [
        ...makeTitles(360, 1000000, "movie"),
        ...makeTitles(40, 2000000, "series"),
      ],
      [
        ...makeTitles(690, 1001000, "movie"),
        ...makeTitles(60, 2001000, "series"),
      ],
      [
        ...makeTitles(680, 1002000, "movie"),
        ...makeTitles(70, 2002000, "series"),
      ],
      [
        ...makeTitles(670, 1003000, "movie"),
        ...makeTitles(80, 2003000, "series"),
      ],
      [
        ...makeTitles(660, 1004000, "movie"),
        ...makeTitles(90, 2004000, "series"),
      ],
      [
        ...makeTitles(650, 1005000, "movie"),
        ...makeTitles(100, 2005000, "series"),
      ],
    ];
    const ascRoute = seedCatalogRoute({
      sourceRef: LIST_REF,
      sortOption: "added_at-asc",
    });
    const descRoute = seedCatalogRoute({
      accountId: ascRoute.accountId,
      sourceRef: OWNER,
      sortOption: "added_at-desc",
    });
    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [LIST_REF, { pages }],
        [OWNER, { pages }],
      ]),
    );

    const allSeriesAsc = pages.flat().filter((item) => item.type === "series");
    expect(await fetchCatalogPage(ascRoute.listId, "series")).toEqual(
      allSeriesAsc.slice(0, 100).map((item) => item.id),
    );
    await background.settle();
    expect(calls.filter((c) => c.id === LIST_REF).map((c) => c.after)).toEqual([
      null,
      "1",
    ]);

    expect(
      await fetchCatalogPage(ascRoute.listId, "series", "skip=100"),
    ).toEqual(allSeriesAsc.slice(100, 200).map((item) => item.id));
    await background.settle();
    expect(
      calls.filter((c) => c.id === LIST_REF).map((c) => [c.after, c.priority]),
    ).toEqual([
      [null, "interactive"],
      ["1", "interactive"],
      ["2", "interactive"],
      ["3", "interactive"],
      ["4", "background"],
    ]);

    expect(
      await fetchCatalogPage(ascRoute.listId, "series", "skip=200"),
    ).toEqual(allSeriesAsc.slice(200, 300).map((item) => item.id));
    expect(
      calls.filter((c) => c.id === LIST_REF && c.priority === "interactive"),
    ).toHaveLength(4);
    await background.settle();
    expect(
      calls.filter((c) => c.id === LIST_REF).map((c) => [c.after, c.priority]),
    ).toEqual([
      [null, "interactive"],
      ["1", "interactive"],
      ["2", "interactive"],
      ["3", "interactive"],
      ["4", "background"],
      ["5", "background"],
    ]);

    const allSeriesDesc = pages
      .flat()
      .toReversed()
      .filter((item) => item.type === "series");
    expect(
      await fetchCatalogPage(descRoute.listId, "series", "skip=100"),
    ).toEqual(allSeriesDesc.slice(100, 200).map((item) => item.id));
    await background.settle();
    const descCalls = calls.filter((c) => c.id === OWNER);
    expect(descCalls.at(-1)?.priority).toBe("background");
    expect(descCalls.at(-1)?.reverse).toBe(true);
    const interactiveBeforeNext = descCalls.filter(
      (c) => c.priority === "interactive",
    ).length;
    expect(
      await fetchCatalogPage(descRoute.listId, "series", "skip=200"),
    ).toEqual(allSeriesDesc.slice(200, 300).map((item) => item.id));
    expect(
      calls.filter((c) => c.id === OWNER && c.priority === "interactive"),
    ).toHaveLength(interactiveBeforeNext);
    await background.settle();
  });

  it("strictly caps concurrent prefetches and sheds work past the queue limit", async () => {
    const totalSources = MAX_CONCURRENT_PREFETCHES + MAX_QUEUED_PREFETCHES + 4;
    const refs = Array.from(
      { length: totalSources },
      (_, i) => `ls990000${String(i).padStart(2, "0")}`,
    );
    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");

    let activePrefetches = 0;
    let peakPrefetches = 0;
    let drain = false;
    const gates: ReturnType<typeof Promise.withResolvers<void>>[] = [];
    const firstBatchFull = Promise.withResolvers<void>();

    const sources = new Map<string, PagedSourceConfig>();
    for (const ref of refs) {
      sources.set(ref, {
        pages: [page0, page1, page2],
        onPage: async (call, index) => {
          if (index === 1 && call.priority === "background") {
            activePrefetches++;
            peakPrefetches = Math.max(peakPrefetches, activePrefetches);
            try {
              if (!drain) {
                const gate = Promise.withResolvers<void>();
                gates.push(gate);
                if (gates.length === MAX_CONCURRENT_PREFETCHES) {
                  firstBatchFull.resolve();
                }
                await gate.promise;
              }
            } finally {
              activePrefetches--;
            }
          }
          return undefined;
        },
      });
    }
    const calls = servePagedImdb(sources);

    try {
      for (const ref of refs) {
        await readCatalogSource(imdbProvider, ref, {
          connection: null,
          prefix: makePrefix("movie", 100),
        });
      }
      await background.settle();
      expect(calls.filter((c) => c.after === "1")).toHaveLength(0);

      for (const ref of refs) {
        await readCatalogSource(imdbProvider, ref, {
          connection: null,
          prefix: makePrefix("movie", 400),
        });
      }
      await firstBatchFull.promise;
      expect(peakPrefetches).toBe(MAX_CONCURRENT_PREFETCHES);
      expect(activePrefetches).toBe(MAX_CONCURRENT_PREFETCHES);

      const queuedRef = refs[MAX_CONCURRENT_PREFETCHES];
      const interactiveBypass = await readCatalogSource(
        imdbProvider,
        queuedRef,
        {
          connection: null,
          prefix: makePrefix("movie", 500),
        },
      );
      expect(interactiveBypass.entries).toHaveLength(1150);

      drain = true;
      for (const gate of gates) gate.resolve();
      await background.settle();

      const bgCalls = calls.filter(
        (c) => c.after === "1" && c.priority === "background",
      );
      expect(peakPrefetches).toBeLessThanOrEqual(MAX_CONCURRENT_PREFETCHES);
      expect(bgCalls).toHaveLength(
        MAX_CONCURRENT_PREFETCHES + MAX_QUEUED_PREFETCHES - 1,
      );
      expect(
        calls.filter((c) => c.id === queuedRef && c.after === "1"),
      ).toHaveLength(1);
    } finally {
      drain = true;
      for (const gate of gates) gate.resolve();
    }
  });

  it("does not trigger on complete sources, search, filters, manual refresh, background reads, connections or disabled provider", async () => {
    const shortList = "ls880000101";
    const fullCachedList = "ls880000102";
    const filteredList = "ls880000103";
    const manualList = "ls880000104";
    const bgList = "ls880000105";
    const connectedList = "ls880000106";

    const page0 = makeTitles(400, 1000000, "movie", ["Action"]);
    const page1 = makeTitles(750, 1000400, "movie", ["Action"]);
    const page2 = makeTitles(750, 1001150, "movie", ["Action"]);

    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [shortList, { pages: [page0] }],
        [fullCachedList, { pages: [page0, page1, page2] }],
        [filteredList, { pages: [page0, page1, page2] }],
        [manualList, { pages: [page0, page1, page2] }],
        [bgList, { pages: [page0, page1, page2] }],
        [connectedList, { pages: [page0, page1, page2] }],
      ]),
    );

    await readCatalogSource(imdbProvider, shortList, {
      connection: null,
      prefix: makePrefix("movie", 400),
    });
    await background.settle();
    expect(
      calls.filter((c) => c.id === shortList && c.priority === "background"),
    ).toEqual([]);

    await readCatalogSource(imdbProvider, fullCachedList, { connection: null });
    const countAfterFull = calls.filter((c) => c.id === fullCachedList).length;
    await readCatalogSource(imdbProvider, fullCachedList, {
      connection: null,
      prefix: makePrefix("movie", 400),
    });
    await background.settle();
    expect(calls.filter((c) => c.id === fullCachedList)).toHaveLength(
      countAfterFull,
    );

    const route = seedCatalogRoute({ sourceRef: filteredList });
    await fetchCatalogPage(route.listId, "movie", "skip=300&search=Movie");
    await fetchCatalogPage(route.listId, "movie", "skip=300&genre=Action");
    await background.settle();
    expect(
      calls.filter((c) => c.id === filteredList && c.priority === "background"),
    ).toEqual([]);

    await readCatalogSource(imdbProvider, manualList, {
      connection: null,
      forceRefresh: true,
      prefix: makePrefix("movie", 400),
    });
    await background.settle();
    expect(
      calls.filter((c) => c.id === manualList && c.priority === "background"),
    ).toEqual([]);

    await withReadPriority("background", () =>
      readCatalogSource(imdbProvider, bgList, {
        connection: null,
        prefix: makePrefix("movie", 400),
      }),
    );
    await background.settle();
    expect(calls.filter((c) => c.id === bgList && c.after === "1")).toEqual([]);

    const fakeConnection: ConnectionAccess = {
      accountId: "acc-1",
      provider: "imdb",
      username: "user",
      authorization: "auth-1",
      getAccessToken: async () => "token",
      reportRefused: async () => undefined,
      reportWorking: async () => undefined,
    };
    await readCatalogSource(imdbProvider, connectedList, {
      connection: fakeConnection,
      prefix: makePrefix("movie", 400),
    });
    await background.settle();
    expect(
      calls.filter((c) => c.id === connectedList && c.after === "1"),
    ).toEqual([]);

    const disabledRef = "ls880000107";
    sourcesWithDisabledCheck: {
      const disabledCalls = servePagedImdb(
        new Map([[disabledRef, { pages: [page0, page1, page2] }]]),
      );
      await readCatalogSource(imdbProvider, disabledRef, {
        connection: null,
        prefix: makePrefix("movie", 100),
      });
      vi.stubEnv("DISABLED_PROVIDERS", "imdb");
      await readCatalogSource(imdbProvider, disabledRef, {
        connection: null,
        prefix: makePrefix("movie", 400),
      });
      await background.settle();
      expect(disabledCalls.filter((c) => c.after === "1")).toEqual([]);
      break sourcesWithDisabledCheck;
    }
  });

  it("applies failure cooldown to background retries without blocking interactive recovery", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const origin = Date.parse("2026-12-16T12:00:00.000Z");
    vi.setSystemTime(origin);

    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");
    let failPage1 = true;

    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [
          LIST_REF,
          {
            pages: [page0, page1, page2],
            onPage: (_call, index) => {
              if (index === 1 && failPage1) {
                return new HttpResponse("IMDb down", { status: 503 });
              }
              return undefined;
            },
          },
        ],
      ]),
    );

    const firstResult = await readCatalogSource(imdbProvider, LIST_REF, {
      connection: null,
      prefix: makePrefix("movie", 400),
    });
    expect(firstResult.entries).toHaveLength(400);
    await background.settle();
    expect(calls.filter((c) => c.after === "1")).toHaveLength(1);

    await readCatalogSource(imdbProvider, LIST_REF, {
      connection: null,
      prefix: makePrefix("movie", 400),
    });
    await background.settle();
    expect(calls.filter((c) => c.after === "1")).toHaveLength(1);

    failPage1 = false;
    const interactiveRecovery = await readCatalogSource(
      imdbProvider,
      LIST_REF,
      {
        connection: null,
        prefix: makePrefix("movie", 500),
      },
    );
    expect(interactiveRecovery.entries).toHaveLength(1150);
    expect(calls.filter((c) => c.after === "1")).toHaveLength(2);

    vi.setSystemTime(origin + PREFETCH_FAILURE_COOLDOWN_MS + 1000);
  });

  it.each(["private", "not_found"] as const)(
    "evicts a persisted first page after %s during a background prefetch",
    async (reason) => {
      const { listId } = seedCatalogRoute({ sourceRef: LIST_REF });
      let revoked = false;
      servePagedImdb(
        new Map([
          [
            LIST_REF,
            {
              pages: [makeTitles(400, 1000000), makeTitles(750, 1000400)],
              onPage: () =>
                revoked
                  ? HttpResponse.json({
                      data: {
                        list:
                          reason === "private"
                            ? { id: LIST_REF, visibility: { id: "PRIVATE" } }
                            : null,
                      },
                    })
                  : undefined,
            },
          ],
        ]),
      );
      expect(await fetchCatalogPage(listId, "movie")).toHaveLength(100);
      await background.settle();
      revoked = true;
      expect(await fetchCatalogPage(listId, "movie", "skip=300")).toHaveLength(
        100,
      );
      await background.settle();
      clearPublicSourceReads();
      expect(await fetchCatalogPage(listId, "movie")).toEqual([
        "stremlist:unavailable:" + reason,
      ]);
    },
  );

  it("evicts cached first pages on revocation during background prefetch and resumes after manual refresh", async () => {
    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");
    let revoked = false;

    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [
          LIST_REF,
          {
            pages: [page0, page1, page2],
            onPage: () => {
              if (!revoked) return undefined;
              return HttpResponse.json({
                data: {
                  list: {
                    id: LIST_REF,
                    visibility: { id: "PRIVATE" },
                    titleListItemSearch: {
                      total: 0,
                      edges: [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              });
            },
          },
        ],
      ]),
    );

    await readCatalogSource(imdbProvider, LIST_REF, {
      connection: null,
      prefix: makePrefix("movie", 100),
    });
    await background.settle();
    expect(calls).toHaveLength(1);

    revoked = true;
    await readCatalogSource(imdbProvider, LIST_REF, {
      connection: null,
      prefix: makePrefix("movie", 400),
    });
    await background.settle();
    expect(calls.map((c) => [c.after, c.priority])).toEqual([
      [null, "interactive"],
      ["1", "background"],
    ]);

    await expect(
      readCatalogSource(imdbProvider, LIST_REF, {
        connection: null,
        prefix: makePrefix("movie", 100),
      }),
    ).rejects.toMatchObject({ reason: "private" });

    revoked = false;
    const refreshed = await readCatalogSource(imdbProvider, LIST_REF, {
      connection: null,
      forceRefresh: true,
    });
    expect(refreshed.complete).toBe(true);
    expect(refreshed.entries).toHaveLength(1900);
  });

  it("preserves ReversePageUnsupportedError fallback after a reverse prefetch rejection", async () => {
    const page0 = makeTitles(400, 1000000, "movie");
    const page1 = makeTitles(750, 1000400, "movie");
    const page2 = makeTitles(750, 1001150, "movie");

    const calls = servePagedImdb(
      new Map<string, PagedSourceConfig>([
        [
          OWNER,
          {
            pages: [page0, page1, page2],
            onPage: (call, index) => {
              if (call.reverse && index === 1) {
                return new HttpResponse("Sort unsupported on page 1", {
                  status: 400,
                });
              }
              return undefined;
            },
          },
        ],
      ]),
    );

    const firstDesc = await readCatalogSource(imdbProvider, OWNER, {
      connection: null,
      prefix: makePrefix("movie", 400, true),
    });
    expect(firstDesc.entries).toHaveLength(400);
    await background.settle();
    expect(calls.map((c) => [c.after, c.reverse, c.priority])).toEqual([
      [null, true, "interactive"],
      ["1", true, "background"],
    ]);

    const fallback = await readCatalogSource(imdbProvider, OWNER, {
      connection: null,
      prefix: makePrefix("movie", 500, true),
    });
    expect(fallback.entries).toHaveLength(1900);
    expect(fallback.complete).toBe(true);
    expect(fallback.entries[0]?.imdbId).toBe(page0[0]?.id);
    expect(fallback.entries.at(-1)?.imdbId).toBe(page2.at(-1)?.id);
  });

  it("enforces per-source-direction concurrency while keeping asc and desc directions isolated", async () => {
    const ascStarted = Promise.withResolvers<void>();
    const descStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let ascCalls = 0;
    let descCalls = 0;

    try {
      const firstAsc = scheduleNextPagePrefetch({
        sourceKey: `imdb:${LIST_REF}`,
        directionKey: `imdb:${LIST_REF}:asc`,
        nextKey: `imdb:${LIST_REF}:asc:page1`,
        canRun: () => true,
        isOriginFresh: () => true,
        runFetch: async () => {
          ascCalls++;
          ascStarted.resolve();
          await release.promise;
        },
        onRevoked: () => undefined,
      });
      const secondAsc = scheduleNextPagePrefetch({
        sourceKey: `imdb:${LIST_REF}`,
        directionKey: `imdb:${LIST_REF}:asc`,
        nextKey: `imdb:${LIST_REF}:asc:page2`,
        canRun: () => true,
        isOriginFresh: () => true,
        runFetch: async () => {
          ascCalls++;
        },
        onRevoked: () => undefined,
      });
      const firstDesc = scheduleNextPagePrefetch({
        sourceKey: `imdb:${LIST_REF}`,
        directionKey: `imdb:${LIST_REF}:desc`,
        nextKey: `imdb:${LIST_REF}:desc:page1`,
        canRun: () => true,
        isOriginFresh: () => true,
        runFetch: async () => {
          descCalls++;
          descStarted.resolve();
          await release.promise;
        },
        onRevoked: () => undefined,
      });

      expect(MAX_PREFETCHES_PER_SOURCE).toBe(1);
      expect(firstAsc).toBe(true);
      expect(secondAsc).toBe(false);
      expect(firstDesc).toBe(true);

      await Promise.all([ascStarted.promise, descStarted.promise]);
      expect(ascCalls).toBe(1);
      expect(descCalls).toBe(1);
    } finally {
      release.resolve();
    }
    await background.settle();
  });
});
