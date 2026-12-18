import { imdbProvider } from "../../providers/imdb";
import { http, HttpResponse } from "msw";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { beforeEach, expect, it } from "vite-plus/test";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import {
  FakeImdb,
  IMDB_GRAPHQL,
  imdbTitle,
  imdbRequest,
} from "../../test/helpers/imdb.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { resetR2 } from "../../test/helpers/r2.test-utils";
import { sortCatalog } from "../catalog-sort";
import { forgetMemoryCache, getCachedList } from "../list-cache";
import { getListCatalog } from "../lists";
import type { ListRead } from "../lists";
import { IMDB_SHORT_TITLE_SLOTS } from "../imdb-scraper";
import { hasImdbSortCapacity, readImdbSortedPage } from "../imdb-sorted-page";
import {
  clearPublicSourceReads,
  rememberImdbSize,
  warmPublicImdbSource,
} from "../public-source-reads";
import { resolveSourceLink } from "../source-links";
import { recordRefreshOutcome } from "../sync-status";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const list = {
  id: "44444444-4444-4444-8444-444444444444",
  provider: "imdb",
  sourceRef: "ls1234567",
} as const;
const titles: StremioMeta[] = Array.from({ length: 1250 }, (_, i) => ({
  id: "tt" + String(6_000_000 + i),
  name: "Test " + String(i),
  poster: null,
  posterShape: "poster",
  type: i % 4 === 0 ? "series" : "movie",
  genres: [],
  description: String(i),
  imdbRating: String(i % 10),
}));
const read: ListRead = {
  accountId: "sl_0000000000000000000000",
  allowConnection: false,
  policy: "catalog",
  sort: { by: "random", order: "asc" },
  prefix: { limit: 100, type: "movie" },
};

async function answerPagedImdb(request: Request) {
  const body = imdbRequest.parse(await request.clone().json());
  const { operationName, variables } = body;
  if (
    (operationName === "ListPage" || operationName === "WatchListPage") &&
    !imdb.failures.has(operationName)
  ) {
    const isList = operationName === "ListPage";
    const id = String(isList ? variables.listId : variables.urConst);
    const source = isList ? imdb.lists.get(id) : imdb.watchlists.get(id);
    if (Array.isArray(source)) {
      imdb.requests.push({ operationName, variables });
      const { sort } = variables;
      const reverse =
        typeof sort === "object" &&
        sort !== null &&
        "by" in sort &&
        sort.by === "LIST_ORDER" &&
        "order" in sort &&
        sort.order === "DESC";
      const ordered = reverse ? source.toReversed() : source;
      const offset =
        typeof variables.after === "string" ? Number(variables.after) : 0;
      const first =
        typeof variables.first === "number" ? variables.first : ordered.length;
      const slice = ordered.slice(offset, offset + first);
      const end = offset + slice.length;
      const hasNextPage = end < ordered.length;
      const container = {
        id,
        visibility: { id: "PUBLIC" },
        titleListItemSearch: {
          total: ordered.length,
          pageInfo: {
            hasNextPage,
            endCursor: hasNextPage ? String(end) : null,
          },
          edges: slice.map((meta) => ({ listItem: imdbTitle(meta) })),
        },
      };
      return HttpResponse.json({
        data: isList ? { list: container } : { predefinedList: container },
      });
    }
  }
  return imdb.answer(request);
}

beforeEach(() => {
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  clearPublicSourceReads();
  imdb.reset();
  imdb.lists.set(list.sourceRef, titles);
  for (const m of titles) imdb.titles.set(m.id, m);
  server.use(
    http.post(IMDB_GRAPHQL, ({ request }) => answerPagedImdb(request)),
  );
});

it.each(["asc", "desc"] as const)(
  "serves the warmed %s prefix without publishing a full catalog in the interactive read",
  async (order) => {
    const link = await resolveSourceLink(
      "https://www.imdb.com/list/" + list.sourceRef + "/",
      null,
    );
    expect(link.ok).toBe(true);
    await background.settle();
    const calls = imdb.requestsOf("ListPage").length;
    expect(calls).toBeGreaterThan(0);
    const sort = { by: "added_at" as const, order };
    const first = await getListCatalog(list, { ...read, sort });
    const ordered = order === "desc" ? titles.toReversed() : titles;
    expect(first.metas.map((m) => m.id)).toEqual(
      ordered
        .filter((m) => m.type === "movie")
        .slice(0, 100)
        .map((m) => m.id),
    );
    expect(await getCachedList(list.id, list)).toBeNull();
    const saved = await getListCatalog(list, {
      ...read,
      sort,
      prefix: undefined,
      policy: "prewarm",
    });
    await background.settle();
    expect(saved.metas).toHaveLength(titles.length);
    expect((await getCachedList(list.id, list))?.data.metas).toHaveLength(
      titles.length,
    );
    expect(imdb.requestsOf("ListPage")).toHaveLength(calls);
  },
);

it("keeps the first shuffle stable through a full synchronization and pagination", async () => {
  const initial = await getListCatalog(list, read);
  expect(initial.metas).toHaveLength(100);
  expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
  expect(await getCachedList(list.id, list)).toBeNull();
  const first = initial.metas.map((m) => m.id);
  const full = await getListCatalog(list, {
    ...read,
    prefix: undefined,
    policy: "prewarm",
  });
  await background.settle();
  const ids = full.metas.filter((m) => m.type === "movie").map((m) => m.id);
  expect(ids.slice(0, 100)).toEqual(first);
  expect((await getCachedList(list.id, list))?.data.metas).toHaveLength(
    titles.length,
  );
  forgetMemoryCache();
  clearPublicSourceReads();
  const warm = await getListCatalog(list, read);
  expect(warm.metas.map((m) => m.id)).toEqual(first);
  const next = await getListCatalog(list, {
    ...read,
    prefix: { limit: 200, type: "movie" },
  });
  expect(
    next.metas
      .filter((m) => m.type === "movie")
      .slice(100, 200)
      .map((m) => m.id),
  ).toEqual(ids.slice(100, 200));
});

it("recovers a missing full sync in the background when New titles needs a baseline", async () => {
  const page = await getListCatalog(list, { ...read, ensureHistory: true });
  expect(page.metas).toHaveLength(100);
  await background.settle();
  expect((await getCachedList(list.id, list))?.data.metas).toHaveLength(
    titles.length,
  );
});

it("takes the highest rated movies across the entire list before slicing", async () => {
  const sort = { by: "rating", order: "desc" } as const;
  const initial = await getListCatalog(list, { ...read, sort });
  const expected = sortCatalog(titles, sort, "")
    .filter((m) => m.type === "movie")
    .slice(0, 100);
  expect(initial.metas.map((m) => m.id)).toEqual(expected.map((m) => m.id));
  expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
});

it("refuses a private source even for the first sorted page", async () => {
  imdb.lists.set(list.sourceRef, "private");
  await expect(getListCatalog(list, read)).rejects.toMatchObject({
    reason: "private",
  });
  expect(imdb.requestsOf("TitlesById")).toHaveLength(0);
  expect(await getCachedList(list.id, list)).toBeNull();
});

it("can read the source order while the full import is still running", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body: unknown = await request.clone().json();
      if (
        typeof body === "object" &&
        body &&
        "variables" in body &&
        typeof body.variables === "object" &&
        body.variables &&
        "first" in body.variables &&
        body.variables.first === 750
      ) {
        started.resolve();
        await resume.promise;
      }
      return answerPagedImdb(request);
    }),
  );
  const importing = getListCatalog(list, {
    ...read,
    policy: "prewarm",
    prefix: undefined,
  });
  try {
    await started.promise;
    const initial = await getListCatalog(list, {
      ...read,
      sort: { by: "added_at", order: "asc" },
    });
    expect(initial.metas.map((m) => m.id)).toEqual(
      titles
        .filter((m) => m.type === "movie")
        .slice(0, 100)
        .map((m) => m.id),
    );
  } finally {
    resume.resolve();
    await importing;
  }
});

it("uses the complete import if it wins the race against the lightweight index", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const releaseIndex = Promise.withResolvers<void>();
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body: unknown = await request.clone().json();
      if (typeof body === "object" && body && "operationName" in body) {
        if (body.operationName === "ListPage") {
          started.resolve();
          await resume.promise;
        }
        if (body.operationName === "ListSortIndex") {
          resume.resolve();
          await releaseIndex.promise;
        }
      }
      return answerPagedImdb(request);
    }),
  );
  const importing = getListCatalog(list, {
    ...read,
    policy: "prewarm",
    prefix: undefined,
  });
  try {
    await started.promise;
    const initial = await getListCatalog(list, read);
    const full = await importing;
    expect(
      initial.metas.filter((m) => m.type === "movie").slice(0, 100),
    ).toEqual(full.metas.filter((m) => m.type === "movie").slice(0, 100));
    expect(imdb.requestsOf("TitlesById")).toHaveLength(0);
  } finally {
    resume.resolve();
    releaseIndex.resolve();
    await importing;
  }
});

async function readFirstInSourceOrder() {
  await getListCatalog(list, {
    ...read,
    sort: { by: "added_at", order: "asc" },
  });
  await background.settle();
  expect(imdb.requestsOf("ListPage")).toHaveLength(1);
  expect(await getCachedList(list.id, list)).toBeNull();
}

async function rememberSavedSize(titleCount: number) {
  await recordRefreshOutcome(
    { ...list, listId: list.id },
    { kind: "saved", titleCount },
    null,
  );
}

it.each([
  ["ls1234567", "list/ls1234567", "ValidateList", "ListPage"],
  [
    "ur12345678",
    "user/ur12345678/watchlist",
    "ValidateWatchlist",
    "WatchListPage",
  ],
])(
  "learns the size of %s from the link check without an extra request",
  async (ref, path, check, page) => {
    const subset = titles.slice(0, 25);
    imdb.lists.set(ref, subset);
    imdb.watchlists.set(ref, subset);
    const link = await resolveSourceLink(
      "https://www.imdb.com/" + path + "/",
      null,
    );
    expect(link).toMatchObject({ ok: true, sourceRef: ref });
    const result = await getListCatalog({ ...list, sourceRef: ref }, read);
    expect(result.metas).toHaveLength(25);
    expect(imdb.requests.map((r) => r.operationName)).toEqual([check, page]);
  },
);

it.each([25, 401, 750, 847, 1150, 1151, 1250])(
  "ranks an unknown %i-title source without downloading a probe or persisting a partial result",
  async (size) => {
    const subset = titles.slice(0, size);
    imdb.lists.set(list.sourceRef, subset);
    const sort = { by: "rating", order: "desc" } as const;
    const initial = await getListCatalog(list, { ...read, sort });
    const expected = sortCatalog(subset, sort, "")
      .filter((m) => m.type === "movie")
      .slice(0, 100);
    expect(initial.metas.map((m) => m.id)).toEqual(expected.map((m) => m.id));
    expect(imdb.requests.map((r) => r.operationName)).toEqual([
      "ListSortIndex",
      "TitlesById",
    ]);
    expect(await getCachedList(list.id, list)).toBeNull();
  },
);

it("uses the shared first page for an unknown list when other sorts occupy the title slots", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let waiting = 0;
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body = imdbRequest.parse(await request.clone().json());
      if (
        body.operationName === "ListSortIndex" &&
        String(body.variables.listId).startsWith("ls7")
      ) {
        if (++waiting === IMDB_SHORT_TITLE_SLOTS) started.resolve();
        await resume.promise;
      }
      return answerPagedImdb(request);
    }),
  );
  const busy = Array.from({ length: IMDB_SHORT_TITLE_SLOTS }, (_, index) => {
    const ref = "ls" + String(7000000 + index);
    imdb.lists.set(ref, titles.slice(0, 25));
    return readImdbSortedPage(ref, "movie", { by: "title", order: "asc" }, "g");
  });
  try {
    await started.promise;
    imdb.lists.set(list.sourceRef, titles.slice(0, 25));
    const page = await getListCatalog(list, read);
    expect(page.metas).toHaveLength(25);
    expect(imdb.requests.map((r) => r.operationName)).toEqual(["ListPage"]);

    const large = { ...list, id: crypto.randomUUID(), sourceRef: "ls1234569" };
    imdb.lists.set(large.sourceRef, titles);
    rememberImdbSize(large.sourceRef, titles.length);
    expect(hasImdbSortCapacity(large.sourceRef)).toBe(false);
    expect(warmPublicImdbSource(imdbProvider, large.sourceRef)).toBe(false);
    expect(hasImdbSortCapacity("ls7000000")).toBe(true);
    const ranked = await getListCatalog(large, read);
    expect(ranked.metas).toHaveLength(100);
    expect(imdb.requestsOf("ListSortIndex")).toHaveLength(1);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
  } finally {
    resume.resolve();
    await Promise.all(busy);
  }
  expect(hasImdbSortCapacity(list.sourceRef)).toBe(true);
});

it.each([25, 125, 350, 400])(
  "completes and caches a known %i-title cold list in one IMDb call across two consecutive sorts",
  async (size) => {
    const subset = titles.slice(0, size);
    imdb.lists.set(list.sourceRef, subset);
    await rememberSavedSize(size);

    const byRating = await getListCatalog(list, {
      ...read,
      sort: { by: "rating", order: "desc" },
    });
    await background.settle();
    const byTitle = await getListCatalog(list, {
      ...read,
      sort: { by: "title", order: "asc" },
    });
    await background.settle();

    expect(
      byRating.metas.filter((m) => m.type === "movie").map((m) => m.id),
    ).toEqual(
      sortCatalog(subset, { by: "rating", order: "desc" }, "")
        .filter((m) => m.type === "movie")
        .map((m) => m.id),
    );
    expect(
      byTitle.metas.filter((m) => m.type === "movie").map((m) => m.id),
    ).toEqual(
      sortCatalog(subset, { by: "title", order: "asc" }, "")
        .filter((m) => m.type === "movie")
        .map((m) => m.id),
    );
    expect(imdb.requests).toHaveLength(1);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
    expect(imdb.requestsOf("ListSortIndex")).toHaveLength(0);
    expect(imdb.requestsOf("TitlesById")).toHaveLength(0);
    expect((await getCachedList(list.id, list))?.data.metas).toHaveLength(size);
  },
);

it.each([550, 750, 847, 1150])(
  "fetches the remaining page once for %i titles and persists the full catalog across two sorts",
  async (size) => {
    const subset = titles.slice(0, size);
    imdb.lists.set(list.sourceRef, subset);
    await readFirstInSourceOrder();

    const byRating = await getListCatalog(list, {
      ...read,
      sort: { by: "rating", order: "desc" },
    });
    await background.settle();
    const byTitle = await getListCatalog(list, {
      ...read,
      sort: { by: "title", order: "asc" },
    });
    await background.settle();

    expect(
      byRating.metas
        .filter((m) => m.type === "movie")
        .slice(0, 100)
        .map((m) => m.id),
    ).toEqual(
      sortCatalog(subset, { by: "rating", order: "desc" }, "")
        .filter((m) => m.type === "movie")
        .slice(0, 100)
        .map((m) => m.id),
    );
    expect(
      byTitle.metas
        .filter((m) => m.type === "movie")
        .slice(0, 100)
        .map((m) => m.id),
    ).toEqual(
      sortCatalog(subset, { by: "title", order: "asc" }, "")
        .filter((m) => m.type === "movie")
        .slice(0, 100)
        .map((m) => m.id),
    );
    expect(imdb.requests).toHaveLength(2);
    expect(imdb.requestsOf("ListPage")).toHaveLength(2);
    expect(imdb.requestsOf("ListSortIndex")).toHaveLength(0);
    expect(imdb.requestsOf("TitlesById")).toHaveLength(0);
    expect((await getCachedList(list.id, list))?.data.metas).toHaveLength(size);
  },
);

it("bypasses the probe when a previous save reached more than one page", async () => {
  await rememberSavedSize(1151);
  const subset = titles.slice(0, 1151);
  imdb.lists.set(list.sourceRef, subset);

  const sort = { by: "rating", order: "desc" } as const;
  const page = await getListCatalog(list, { ...read, sort });
  const expected = sortCatalog(subset, sort, "")
    .filter((m) => m.type === "movie")
    .slice(0, 100);

  expect(page.metas.map((m) => m.id)).toEqual(expected.map((m) => m.id));
  expect(imdb.requestsOf("ListPage")).toHaveLength(0);
  expect(imdb.requestsOf("ListSortIndex")).toHaveLength(1);
  expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
  expect(await getCachedList(list.id, list)).toBeNull();
});

it("never treats a stale size hint as proof the list is complete or public", async () => {
  await rememberSavedSize(25);
  const initial = await getListCatalog(list, read);
  expect(initial.metas).toHaveLength(100);
  expect(imdb.requestsOf("ListPage")).toHaveLength(1);
  expect(imdb.requestsOf("ListSortIndex")).toHaveLength(1);
  expect(await getCachedList(list.id, list)).toBeNull();
  clearPublicSourceReads();
  await rememberSavedSize(25);
  imdb.lists.set(list.sourceRef, "private");
  await expect(
    getListCatalog(list, { ...read, sort: { by: "year", order: "desc" } }),
  ).rejects.toMatchObject({ reason: "private" });
});

it("never treats an unexpectedly incomplete second page as a complete snapshot", async () => {
  const subset = titles.slice(0, 1100);
  imdb.lists.set(list.sourceRef, subset);
  await readFirstInSourceOrder();
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body = imdbRequest.parse(await request.clone().json());
      if (body.operationName === "ListPage" && body.variables.after === "400") {
        imdb.requests.push({
          operationName: "ListPage",
          variables: body.variables,
        });
        return HttpResponse.json({
          data: {
            list: {
              id: list.sourceRef,
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: 1300,
                pageInfo: { hasNextPage: true, endCursor: "1100" },
                edges: subset
                  .slice(400, 1100)
                  .map((meta) => ({ listItem: imdbTitle(meta) })),
              },
            },
          },
        });
      }
      return answerPagedImdb(request);
    }),
  );

  const sort = { by: "rating", order: "desc" } as const;
  const page = await getListCatalog(list, { ...read, sort });
  expect(page.metas).toHaveLength(100);
  expect(imdb.requestsOf("ListSortIndex")).toHaveLength(1);
  expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
  expect(await getCachedList(list.id, list)).toBeNull();
});

it.each([350, 800, 847])(
  "never publishes a truncated prefix when page two reports %i and fewer titles arrive",
  async (total) => {
    const subset = titles.slice(0, 847);
    imdb.lists.set(list.sourceRef, subset);
    await readFirstInSourceOrder();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const body = imdbRequest.parse(await request.clone().json());
        if (
          body.operationName === "ListPage" &&
          body.variables.after === "400"
        ) {
          imdb.requests.push({
            operationName: "ListPage",
            variables: body.variables,
          });
          return HttpResponse.json({
            data: {
              list: {
                id: list.sourceRef,
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  edges: subset
                    .slice(400, Math.min(total, 800))
                    .map((meta) => ({ listItem: imdbTitle(meta) })),
                },
              },
            },
          });
        }
        return answerPagedImdb(request);
      }),
    );

    const sort = { by: "rating", order: "desc" } as const;
    const page = await getListCatalog(list, { ...read, sort });
    expect(page.metas).toHaveLength(100);
    expect(imdb.requestsOf("ListPage")).toHaveLength(2);
    expect(imdb.requestsOf("ListSortIndex")).toHaveLength(1);
    expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
    expect(await getCachedList(list.id, list)).toBeNull();
  },
);

it("never promotes a snapshot when the second page returns more entries than the first page total promised", async () => {
  const subset = titles.slice(0, 847);
  const grown = titles.slice(0, 900);
  imdb.lists.set(list.sourceRef, subset);
  await readFirstInSourceOrder();
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body = imdbRequest.parse(await request.clone().json());
      if (body.operationName === "ListPage" && body.variables.after === "400") {
        imdb.requests.push({
          operationName: "ListPage",
          variables: body.variables,
        });
        return HttpResponse.json({
          data: {
            list: {
              id: list.sourceRef,
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: grown.length,
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: grown
                  .slice(400)
                  .map((meta) => ({ listItem: imdbTitle(meta) })),
              },
            },
          },
        });
      }
      return answerPagedImdb(request);
    }),
  );

  const sort = { by: "rating", order: "desc" } as const;
  const page = await getListCatalog(list, { ...read, sort });
  expect(page.metas).toHaveLength(100);
  expect(imdb.requestsOf("ListPage")).toHaveLength(2);
  expect(imdb.requestsOf("ListSortIndex")).toHaveLength(1);
  expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
  expect(await getCachedList(list.id, list)).toBeNull();
});

it("evicts cached first pages and refuses titles when a source turns private mid-read", async () => {
  const sortA = { by: "rating", order: "desc" } as const;
  const sortB = { by: "title", order: "asc" } as const;
  const initial = await getListCatalog(list, { ...read, sort: sortA });
  expect(initial.metas).toHaveLength(100);

  imdb.lists.set(list.sourceRef, "private");
  await expect(
    getListCatalog(list, { ...read, sort: sortB }),
  ).rejects.toMatchObject({ reason: "private" });

  await expect(
    getListCatalog(list, { ...read, sort: { by: "added_at", order: "asc" } }),
  ).rejects.toMatchObject({ reason: "private" });
  expect(await getCachedList(list.id, list)).toBeNull();
});

it("keeps the interactive sorted read working when an in-flight preparation fails transiently", async () => {
  const prepStarted = Promise.withResolvers<void>();
  const failPrep = Promise.withResolvers<void>();
  const indexStarted = Promise.withResolvers<void>();
  const releaseIndex = Promise.withResolvers<void>();
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body = imdbRequest.parse(await request.clone().json());
      if (body.operationName === "ListPage") {
        prepStarted.resolve();
        await failPrep.promise;
        return new HttpResponse("Service Unavailable", { status: 503 });
      }
      if (body.operationName === "ListSortIndex") {
        indexStarted.resolve();
        await releaseIndex.promise;
      }
      return answerPagedImdb(request);
    }),
  );

  const importing = getListCatalog(list, {
    ...read,
    policy: "prewarm",
    prefix: undefined,
  });
  void importing.catch(() => undefined);

  try {
    await prepStarted.promise;
    const sort = { by: "rating", order: "desc" } as const;
    const interactive = getListCatalog(list, { ...read, sort });
    await indexStarted.promise;
    failPrep.resolve();
    await expect(importing).rejects.toMatchObject({ reason: "unavailable" });
    releaseIndex.resolve();

    const page = await interactive;
    const expected = sortCatalog(titles, sort, "")
      .filter((m) => m.type === "movie")
      .slice(0, 100);
    expect(page.metas.map((m) => m.id)).toEqual(expected.map((m) => m.id));
    expect(imdb.requestsOf("TitlesById")).toHaveLength(1);
  } finally {
    failPrep.resolve();
    releaseIndex.resolve();
    await importing.catch(() => undefined);
  }
});

it("preserves explicit private refusal when an in-flight preparation is rejected as private", async () => {
  const prepStarted = Promise.withResolvers<void>();
  const refusePrep = Promise.withResolvers<void>();
  const indexStarted = Promise.withResolvers<void>();
  const releaseIndex = Promise.withResolvers<void>();
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      const body = imdbRequest.parse(await request.clone().json());
      if (body.operationName === "ListPage") {
        prepStarted.resolve();
        await refusePrep.promise;
        imdb.lists.set(list.sourceRef, "private");
        return answerPagedImdb(request);
      }
      if (body.operationName === "ListSortIndex") {
        indexStarted.resolve();
        await releaseIndex.promise;
      }
      return answerPagedImdb(request);
    }),
  );

  const importing = getListCatalog(list, {
    ...read,
    policy: "prewarm",
    prefix: undefined,
  });
  void importing.catch(() => undefined);

  try {
    await prepStarted.promise;
    const interactive = getListCatalog(list, {
      ...read,
      sort: { by: "rating", order: "desc" },
    });
    await indexStarted.promise;
    refusePrep.resolve();
    await expect(importing).rejects.toMatchObject({ reason: "private" });
    await expect(interactive).rejects.toMatchObject({ reason: "private" });
    expect(imdb.requestsOf("TitlesById")).toHaveLength(0);
    expect(await getCachedList(list.id, list)).toBeNull();
  } finally {
    refusePrep.resolve();
    releaseIndex.resolve();
    await importing.catch(() => undefined);
  }
});
