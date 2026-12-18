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
import { readQueue, withReadPriority } from "../../providers/read-priority";
import { SourceUnavailableError } from "../../providers/types";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { CATALOG_PAGE_SIZE } from "../catalog-pages";
import type { CatalogSort } from "../catalog-sort";
import { sortCatalog } from "../catalog-sort";
import {
  fetchList,
  fetchWatchlist,
  IMDB_SORT_INDEX_LIMIT,
} from "../imdb-scraper";
import {
  IMDB_SORTED_PAGE_HYDRATE_TIMEOUT_MS,
  IMDB_SORTED_PAGE_INDEX_TIMEOUT_MS,
  IMDB_SORTED_PAGE_MAX_IN_FLIGHT_HYDRATIONS,
  IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES,
  readImdbSortedPage,
} from "../imdb-sorted-page";

const GRAPHQL_ENDPOINT = "https://api.graphql.imdb.com/";

const graphqlRequestSchema = z.object({
  operationName: z.string(),
  query: z.string(),
  variables: z.record(z.string(), z.unknown()),
});
type GraphQLRequest = z.infer<typeof graphqlRequestSchema>;

interface RawTitle {
  id: string;
  titleText: { text: string | null } | null;
  titleType: { text: string | null } | null;
  releaseYear: { year: number | null } | null;
  releaseDate: {
    year: number | null;
    month: number | null;
    day: number | null;
  } | null;
  ratingsSummary: { aggregateRating: number | null } | null;
  titleGenres: { genres: { genre: { text: string } }[] };
  plot: { plotText: { plainText: string } };
  primaryImage: { url: string | null };
  runtime: { seconds: number | null } | null;
  principalCredits: {
    category: { id: string };
    credits: { name: { nameText: { text: string } } }[];
  }[];
}

const server = useMswServer();
const originalDisabledProviders = process.env.DISABLED_PROVIDERS;

beforeEach(() => {
  delete process.env.DISABLED_PROVIDERS;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalDisabledProviders === undefined) {
    delete process.env.DISABLED_PROVIDERS;
  } else {
    process.env.DISABLED_PROVIDERS = originalDisabledProviders;
  }
});

function makeTitle(index: number, overrides: Partial<RawTitle> = {}) {
  const id = `tt${String(1_000_000 + index)}`;
  const year = 1970 + (index % 55);
  return {
    id,
    titleText: { text: `Title ${String(index).padStart(4, "0")}` },
    titleType: { text: index % 3 === 0 ? "TV Series" : "Movie" },
    releaseYear: { year },
    releaseDate: {
      year,
      month: 1 + (index % 12),
      day: 1 + (index % 28),
    },
    ratingsSummary: {
      aggregateRating: Number((5 + (index % 45) / 10).toFixed(1)),
    },
    titleGenres: {
      genres: [{ genre: { text: index % 2 === 0 ? "Drama" : "Sci-Fi" } }],
    },
    plot: { plotText: { plainText: `Plot for ${id}` } },
    primaryImage: { url: `https://example.com/${id}.jpg` },
    runtime: { seconds: (80 + (index % 70)) * 60 },
    principalCredits: [
      {
        category: { id: "director" },
        credits: [{ name: { nameText: { text: `Director ${index % 20}` } } }],
      },
      {
        category: { id: "cast" },
        credits: [{ name: { nameText: { text: `Actor ${index % 30}` } } }],
      },
    ],
    ...overrides,
  } satisfies RawTitle;
}

function extractTitleSelection(query: string) {
  const marker = /listItem:\s*title\s*\{/u.exec(query);
  if (!marker) throw new Error(`Missing title selection in query: ${query}`);
  let depth = 1;
  let index = marker.index + marker[0].length;
  while (index < query.length && depth > 0) {
    if (query[index] === "{") depth += 1;
    else if (query[index] === "}") depth -= 1;
    index += 1;
  }
  return query.slice(marker.index + marker[0].length, index - 1);
}

function toLightNode(title: RawTitle, query?: string) {
  if (!query) {
    return {
      id: title.id,
      titleText: title.titleText,
      titleType: title.titleType,
      releaseYear: title.releaseYear,
      releaseDate: title.releaseDate,
      ratingsSummary: title.ratingsSummary,
      runtime: title.runtime,
    };
  }
  const selection = extractTitleSelection(query);
  const node: Record<string, unknown> = {};
  if (/\bid\b/u.test(selection)) node.id = title.id;
  if (/\btitleText\b/u.test(selection)) node.titleText = title.titleText;
  if (/\btitleType\b/u.test(selection)) node.titleType = title.titleType;
  if (/\breleaseYear\b/u.test(selection)) node.releaseYear = title.releaseYear;
  if (/\breleaseDate\b/u.test(selection)) node.releaseDate = title.releaseDate;
  if (/\bratingsSummary\b/u.test(selection)) {
    node.ratingsSummary = title.ratingsSummary;
  }
  if (/\bruntime\b/u.test(selection)) node.runtime = title.runtime;
  return node;
}

function serveImdb(
  titles: RawTitle[],
  options: {
    kind?: "list" | "watchlist";
    visibility?: string | null;
    total?: number;
    hasNextPage?: boolean;
    mutateHydrated?: (title: RawTitle) => RawTitle | null;
  } = {},
) {
  const {
    kind = "list",
    visibility = "PUBLIC",
    total = titles.length,
    hasNextPage = false,
    mutateHydrated,
  } = options;
  const byId = new Map<string, RawTitle>();
  for (const title of titles) {
    if (!byId.has(title.id)) byId.set(title.id, title);
  }
  const sent: GraphQLRequest[] = [];

  server.use(
    http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
      const parsed = graphqlRequestSchema.parse(await request.json());
      sent.push(parsed);

      if (
        parsed.operationName === "ListSortIndex" ||
        parsed.operationName === "WatchListSortIndex"
      ) {
        const start = Number(
          z
            .string()
            .parse(parsed.variables.after ?? "page-0")
            .slice(5),
        );
        const end = start + Number(parsed.variables.first);
        const more = end < titles.length;
        const container = {
          id: "ls1",
          visibility: visibility === null ? null : { id: visibility },
          titleListItemSearch: {
            total,
            pageInfo: {
              hasNextPage: hasNextPage || more,
              endCursor: more ? "page-" + String(end) : null,
            },
            edges: titles.slice(start, end).map((title) => ({
              listItem: toLightNode(title, parsed.query),
            })),
          },
        };
        return HttpResponse.json({
          data:
            kind === "list"
              ? { list: container }
              : { predefinedList: container },
        });
      }

      if (
        parsed.operationName === "ListPage" ||
        parsed.operationName === "WatchListPage"
      ) {
        const container = {
          id: "ls1",
          visibility: visibility === null ? null : { id: visibility },
          titleListItemSearch: {
            total: titles.length,
            pageInfo: { hasNextPage: false, endCursor: null },
            edges: titles.map((title) => ({
              node: { createdDate: "2026-01-01T00:00:00.000Z" },
              listItem: title,
            })),
          },
        };
        return HttpResponse.json({
          data:
            kind === "list"
              ? { list: container }
              : { predefinedList: container },
        });
      }

      if (parsed.operationName === "TitlesById") {
        const ids = z.array(z.string()).parse(parsed.variables.ids);
        return HttpResponse.json({
          data: {
            titles: ids.map((id) => {
              const found = byId.get(id);
              if (!found) return null;
              return mutateHydrated ? mutateHydrated(found) : found;
            }),
          },
        });
      }

      throw new Error(`Unexpected operation: ${parsed.operationName}`);
    }),
  );

  return sent;
}

function uniqueByKey<T extends { id: string; type: string }>(metas: T[]) {
  const seen = new Set<string>();
  return metas.filter((meta) => {
    const key = `${meta.type}:${meta.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

describe("readImdbSortedPage", () => {
  it.each(["list", "watchlist"] as const)(
    "considers the last title after a full 1,000-row %s page",
    async (kind) => {
      const titles = Array.from({ length: 1_241 }, (_, i) => makeTitle(i));
      const last = makeTitle(1_241, {
        ratingsSummary: { aggregateRating: 10 },
      });
      titles.push(last);
      const sent = serveImdb(titles, { kind });
      const result = await readImdbSortedPage(
        kind === "list" ? "ls4321" : "ur4321",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      );
      expect(sent[0].query).toContain("endCursor");
      expect(sent[1].variables).toMatchObject({
        first: 242,
        after: "page-1000",
      });
      expect(sent[2].operationName).toBe("TitlesById");
      expect(sent[2].variables.ids).toHaveLength(100);
      expect(sent).toHaveLength(3);
      expect(result?.metas[0].id).toBe(last.id);
      expect(result?.total).toBe(1_242);
    },
  );

  it.each([
    "private",
    "changed total",
    "repeated cursor",
    "missing cursor",
    "truncated",
  ])("never hydrates a partial index after a %s response", async (fault) => {
    let calls = 0;
    const edges = Array.from({ length: 1000 }, (_, i) => ({
      listItem: toLightNode(makeTitle(i)),
    }));
    server.use(
      http.post(GRAPHQL_ENDPOINT, () => {
        calls++;
        if (calls > 2) return new HttpResponse(null, { status: 500 });
        const failed = calls === 2;
        return HttpResponse.json({
          data: {
            list: {
              visibility: {
                id: failed && fault === "private" ? "PRIVATE" : "PUBLIC",
              },
              titleListItemSearch: {
                total: failed && fault === "changed total" ? 2000 : 2100,
                pageInfo: {
                  hasNextPage: !failed || fault !== "changed total",
                  endCursor:
                    failed && fault === "missing cursor"
                      ? null
                      : failed && fault === "truncated"
                        ? "other"
                        : "same",
                },
                edges:
                  failed && fault === "truncated" ? edges.slice(0, 40) : edges,
              },
            },
          },
        });
      }),
    );
    const page = readImdbSortedPage(
      "ls4321",
      "movie",
      { by: "title", order: "asc" },
      "g",
    );
    if (fault === "private")
      await expect(page).rejects.toMatchObject({ reason: "private" });
    else await expect(page).resolves.toBeNull();
    expect(calls).toBe(2);
  });

  it("sends minimal GraphQL index queries for ur/ls and hydrates only <= 100 winners", async () => {
    const titles = Array.from({ length: 240 }, (_, i) => makeTitle(i));
    const watchlistRequests = serveImdb(titles, { kind: "watchlist" });

    const watchlistPage = await readImdbSortedPage(
      "ur101395618",
      "movie",
      { by: "rating", order: "desc" },
      "gen-1",
    );
    expect(watchlistPage?.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(watchlistPage?.total).toBe(240);
    expect(watchlistRequests.map((r) => r.operationName)).toEqual([
      "WatchListSortIndex",
      "TitlesById",
    ]);
    expect(watchlistRequests[0].variables).toEqual({
      urConst: "ur101395618",
      first: 1000,
    });
    for (const forbidden of [
      "plot",
      "titleGenres",
      "primaryImage",
      "principalCredits",
      "createdDate",
      "titleText",
      "releaseYear",
      "releaseDate",
      "runtime",
    ]) {
      expect(watchlistRequests[0].query).not.toContain(forbidden);
    }
    expect(extractTitleSelection(watchlistRequests[0].query)).toContain(
      "ratingsSummary",
    );
    expect(watchlistRequests[1].variables.ids).toHaveLength(CATALOG_PAGE_SIZE);
    const firstMeta = watchlistPage?.metas[0];
    expect(firstMeta?.genres.length).toBeGreaterThan(0);
    expect(firstMeta?.description).toContain("Plot for ");
    expect(firstMeta?.poster).toContain("https://example.com/");
    expect(firstMeta?.director?.length).toBeGreaterThan(0);
    expect(firstMeta?.cast?.length).toBeGreaterThan(0);

    const listRequests = serveImdb(titles, { kind: "list" });
    const listPage = await readImdbSortedPage(
      "ls5000001",
      "series",
      { by: "title", order: "asc" },
      "gen-1",
    );
    expect(listPage?.metas).toHaveLength(80);
    expect(listPage?.total).toBe(240);
    expect(listRequests.map((r) => r.operationName)).toEqual([
      "ListSortIndex",
      "TitlesById",
    ]);
    expect(listRequests[0].variables).toEqual({
      listId: "ls5000001",
      first: 1000,
    });
    for (const forbidden of [
      "releaseYear",
      "releaseDate",
      "ratingsSummary",
      "runtime",
    ]) {
      expect(listRequests[0].query).not.toContain(forbidden);
    }
    expect(extractTitleSelection(listRequests[0].query)).toContain("titleText");
    expect(listRequests[1].variables.ids).toHaveLength(80);
  });

  it.each<[string, CatalogSort, string[], string[]]>([
    [
      "added_at",
      { by: "added_at", order: "desc" },
      ["id", "titleType"],
      ["titleText", "releaseYear", "releaseDate", "ratingsSummary", "runtime"],
    ],
    [
      "random",
      { by: "random", order: "asc" },
      ["id", "titleType"],
      ["titleText", "releaseYear", "releaseDate", "ratingsSummary", "runtime"],
    ],
    [
      "title",
      { by: "title", order: "asc" },
      ["id", "titleType", "titleText"],
      ["releaseYear", "releaseDate", "ratingsSummary", "runtime"],
    ],
    [
      "year",
      { by: "year", order: "desc" },
      ["id", "titleType", "releaseYear"],
      ["titleText", "releaseDate", "ratingsSummary", "runtime"],
    ],
    [
      "rating",
      { by: "rating", order: "desc" },
      ["id", "titleType", "ratingsSummary"],
      ["titleText", "releaseYear", "releaseDate", "runtime"],
    ],
    [
      "released with added_at tieBreak",
      {
        by: "released",
        order: "desc",
        tieBreak: { by: "added_at", order: "desc" },
      },
      ["id", "titleType", "releaseDate"],
      ["titleText", "releaseYear", "ratingsSummary", "runtime"],
    ],
    [
      "runtime with added_at tieBreak",
      {
        by: "runtime",
        order: "asc",
        tieBreak: { by: "added_at", order: "desc" },
      },
      ["id", "titleType", "runtime"],
      ["titleText", "releaseYear", "releaseDate", "ratingsSummary"],
    ],
    [
      "released with title tieBreak",
      {
        by: "released",
        order: "desc",
        tieBreak: { by: "title", order: "asc" },
      },
      ["id", "titleType", "titleText", "releaseDate"],
      ["releaseYear", "ratingsSummary", "runtime"],
    ],
    [
      "runtime with rating tieBreak",
      {
        by: "runtime",
        order: "desc",
        tieBreak: { by: "rating", order: "desc" },
      },
      ["id", "titleType", "ratingsSummary", "runtime"],
      ["titleText", "releaseYear", "releaseDate"],
    ],
  ])(
    "requests strictly necessary GraphQL fields for %s",
    async (_label, sort, required, omitted) => {
      const titles = Array.from({ length: 10 }, (_, i) => makeTitle(i));
      const sent = serveImdb(titles, { kind: "list" });

      const page = await readImdbSortedPage("ls5000099", "movie", sort, "g");
      expect(page).not.toBeNull();
      const selection = extractTitleSelection(sent[0].query);
      for (const field of required) {
        expect(selection).toContain(field);
      }
      for (const field of omitted) {
        expect(selection).not.toContain(field);
      }
    },
  );

  it("matches full scraper + uniqueMetas + sortCatalog bit-for-bit across every sort, tie-break, type, and edge case", async () => {
    const movieSubtypes = [
      "Movie",
      "TV Movie",
      "TV Special",
      "Short",
      "TV Short",
      "Video",
    ];
    const seriesSubtypes = ["TV Series", "TV Mini Series"];

    const titles: RawTitle[] = [];
    for (let i = 0; i < 280; i += 1) {
      const isSeries = i % 2 === 1;
      const type = isSeries
        ? seriesSubtypes[i % seriesSubtypes.length]
        : movieSubtypes[i % movieSubtypes.length];
      titles.push(
        makeTitle(i, {
          titleType: { text: type },
          titleText: {
            text:
              i % 15 === 0
                ? "Été Shared"
                : i % 19 === 0
                  ? "Amélie Shared"
                  : i % 23 === 0
                    ? ""
                    : `Item ${String((i * 73) % 280).padStart(3, "0")}`,
          },
          releaseYear:
            i % 17 === 0
              ? null
              : i % 29 === 0
                ? { year: 0 }
                : { year: 1980 + (i % 45) },
          releaseDate:
            i % 13 === 0
              ? null
              : i % 11 === 0
                ? { year: 2020, month: null, day: null }
                : i % 31 === 0
                  ? { year: 2001, month: 2, day: 29 }
                  : i % 37 === 0
                    ? { year: 2000, month: 2, day: 29 }
                    : {
                        year: 1990 + (i % 35),
                        month: 1 + (i % 12),
                        day: 1 + (i % 28),
                      },
          ratingsSummary:
            i % 14 === 0
              ? null
              : i % 41 === 0
                ? { aggregateRating: 0 }
                : { aggregateRating: Number((4 + (i % 60) / 10).toFixed(1)) },
          runtime:
            i % 16 === 0
              ? null
              : i % 43 === 0
                ? { seconds: 45 }
                : i % 47 === 0
                  ? { seconds: 0 }
                  : { seconds: (60 + (i % 90)) * 60 },
        }),
      );
    }

    titles.splice(
      10,
      0,
      makeTitle(9001, { titleType: { text: "TV Episode" } }),
      makeTitle(9002, { titleType: { text: "Video Game" } }),
      makeTitle(9003, { titleType: null }),
      { ...titles[0] },
      { ...titles[1] },
    );

    serveImdb(titles, { kind: "list" });
    const full = uniqueByKey((await fetchList("ls1234567")).metas);
    expect(full).toHaveLength(280);

    const generation = "0195f8f0-1234-7000-8000-abcdef012345";
    const sorts: CatalogSort[] = [
      { by: "title", order: "asc" },
      { by: "title", order: "desc" },
      { by: "year", order: "asc" },
      { by: "year", order: "desc" },
      { by: "rating", order: "asc" },
      { by: "rating", order: "desc" },
      { by: "released", order: "asc" },
      { by: "released", order: "desc" },
      { by: "runtime", order: "asc" },
      { by: "runtime", order: "desc" },
      { by: "added_at", order: "asc" },
      { by: "added_at", order: "desc" },
      { by: "random", order: "asc" },
      { by: "random", order: "desc" },
      {
        by: "released",
        order: "desc",
        tieBreak: { by: "added_at", order: "desc" },
      },
      {
        by: "released",
        order: "asc",
        tieBreak: { by: "added_at", order: "asc" },
      },
      {
        by: "released",
        order: "desc",
        tieBreak: { by: "title", order: "asc" },
      },
      {
        by: "released",
        order: "desc",
        tieBreak: { by: "random", order: "asc" },
      },
      {
        by: "runtime",
        order: "asc",
        tieBreak: { by: "added_at", order: "desc" },
      },
      {
        by: "runtime",
        order: "desc",
        tieBreak: { by: "rating", order: "desc" },
      },
    ];

    for (const sort of sorts) {
      const fullSorted = sortCatalog(full, sort, generation);
      for (const type of ["movie", "series"] as const) {
        const expected = fullSorted
          .filter((meta) => meta.type === type)
          .slice(0, CATALOG_PAGE_SIZE);
        const actual = await readImdbSortedPage(
          "ls1234567",
          type,
          sort,
          generation,
        );
        expect(actual).not.toBeNull();
        expect(actual?.total).toBe(full.length);
        expect(actual?.metas).toEqual(expected);
      }
    }

    serveImdb(titles, { kind: "watchlist" });
    const fullWatchlist = uniqueByKey(
      (await fetchWatchlist("ur1234567")).metas,
    );
    const otherGen = "other-generation-seed";
    const randomA = await readImdbSortedPage(
      "ur1234567",
      "movie",
      { by: "random", order: "asc" },
      generation,
    );
    const randomB = await readImdbSortedPage(
      "ur1234567",
      "movie",
      { by: "random", order: "asc" },
      otherGen,
    );
    expect(randomA?.metas).toEqual(
      sortCatalog(fullWatchlist, { by: "random", order: "asc" }, generation)
        .filter((m) => m.type === "movie")
        .slice(0, CATALOG_PAGE_SIZE),
    );
    expect(randomB?.metas).toEqual(
      sortCatalog(fullWatchlist, { by: "random", order: "asc" }, otherGen)
        .filter((m) => m.type === "movie")
        .slice(0, CATALOG_PAGE_SIZE),
    );
    expect(randomA?.metas.map((m) => m.id)).not.toEqual(
      randomB?.metas.map((m) => m.id),
    );
  });

  it("handles empty lists, empty target types, and small lists without unnecessary TitlesById calls", async () => {
    const emptySent = serveImdb([], { kind: "watchlist" });
    await expect(
      readImdbSortedPage(
        "ur100001",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      ),
    ).resolves.toEqual({ metas: [], total: 0 });
    expect(emptySent.map((r) => r.operationName)).toEqual([
      "WatchListSortIndex",
    ]);

    const moviesOnly = Array.from({ length: 12 }, (_, i) =>
      makeTitle(i, { titleType: { text: "Movie" } }),
    );
    const moviesSent = serveImdb(moviesOnly, { kind: "list" });
    await expect(
      readImdbSortedPage(
        "ls100001",
        "series",
        { by: "year", order: "desc" },
        "g",
      ),
    ).resolves.toEqual({ metas: [], total: 12 });
    expect(moviesSent.map((r) => r.operationName)).toEqual(["ListSortIndex"]);

    const smallMovies = await readImdbSortedPage(
      "ls100001",
      "movie",
      { by: "year", order: "desc" },
      "g",
    );
    expect(smallMovies?.total).toBe(12);
    expect(smallMovies?.metas).toHaveLength(12);
    expect(moviesSent.map((r) => r.operationName)).toEqual([
      "ListSortIndex",
      "ListSortIndex",
      "TitlesById",
    ]);
  });

  it.each<[string, string, CatalogSort, string]>([
    [
      "ratings ref",
      "ur101395618/ratings",
      { by: "rating", order: "desc" },
      "g",
    ],
    ["chart ref", "imdb:top-250-movies", { by: "rating", order: "desc" }, "g"],
    ["p.handle ref", "p.colneedham", { by: "rating", order: "desc" }, "g"],
    ["whitespace ref", " ls12345", { by: "rating", order: "desc" }, "g"],
    ["unseeded random", "ls12345", { by: "random", order: "asc" }, ""],
    [
      "unseeded random tieBreak",
      "ls12345",
      {
        by: "released",
        order: "desc",
        tieBreak: { by: "random", order: "asc" },
      },
      "",
    ],
  ])(
    "returns null without network calls for %s",
    async (_label, ref, sort, gen) => {
      const sent = serveImdb([makeTitle(1)]);
      await expect(
        readImdbSortedPage(ref, "movie", sort, gen),
      ).resolves.toBeNull();
      expect(sent).toEqual([]);
    },
  );

  it("returns null without network calls when the imdb provider kill switch is disabled", async () => {
    process.env.DISABLED_PROVIDERS = "imdb";
    const sent = serveImdb([makeTitle(1)]);
    await expect(
      readImdbSortedPage(
        "ls12345",
        "movie",
        { by: "title", order: "asc" },
        "g",
      ),
    ).resolves.toBeNull();
    expect(sent).toEqual([]);
  });

  it.each([
    [
      "private watchlist (visibility PRIVATE)",
      "ur999001",
      {
        data: {
          predefinedList: {
            id: "ls1",
            visibility: { id: "PRIVATE" },
            titleListItemSearch: {
              total: 0,
              pageInfo: { hasNextPage: false },
              edges: [],
            },
          },
        },
      },
      "private",
    ],
    [
      "private list (visibility PRIVATE)",
      "ls999001",
      {
        data: {
          list: {
            id: "ls999001",
            visibility: { id: "PRIVATE" },
            titleListItemSearch: {
              total: 0,
              pageInfo: { hasNextPage: false },
              edges: [],
            },
          },
        },
      },
      "private",
    ],
    [
      "private watchlist (GraphQL FORBIDDEN)",
      "ur999002",
      {
        data: { predefinedList: null },
        errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
      },
      "private",
    ],
    [
      "private list (GraphQL FORBIDDEN)",
      "ls999002",
      {
        data: { list: null },
        errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }],
      },
      "private",
    ],
    [
      "missing watchlist (predefinedList: null)",
      "ur999003",
      { data: { predefinedList: null } },
      "not_found",
    ],
    [
      "missing list (list: null)",
      "ls999003",
      { data: { list: null } },
      "not_found",
    ],
  ] as const)(
    "preserves SourceUnavailableError(%s)",
    async (_label, ref, body, expectedReason) => {
      server.use(
        http.post(GRAPHQL_ENDPOINT, () => HttpResponse.json(body), {
          once: true,
        }),
      );
      const read = readImdbSortedPage(
        ref,
        "movie",
        { by: "rating", order: "desc" },
        "g",
      );
      await expect(read).rejects.toBeInstanceOf(SourceUnavailableError);
      await expect(read).rejects.toMatchObject({ reason: expectedReason });
    },
  );

  it.each([
    [
      "total exceeds 10,000 limit",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: IMDB_SORT_INDEX_LIMIT + 1,
                pageInfo: { hasNextPage: true },
                edges: [{ listItem: toLightNode(makeTitle(1)) }],
              },
            },
          },
        }),
    ],
    [
      "hasNextPage is true even when edges.length === total",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: 1,
                pageInfo: { hasNextPage: true },
                edges: [{ listItem: toLightNode(makeTitle(1)) }],
              },
            },
          },
        }),
    ],
    [
      "pageInfo is missing",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: 1,
                edges: [{ listItem: toLightNode(makeTitle(1)) }],
              },
            },
          },
        }),
    ],
    [
      "edges truncated (edges.length < total)",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: 2,
                pageInfo: { hasNextPage: false },
                edges: [{ listItem: toLightNode(makeTitle(1)) }],
              },
            },
          },
        }),
    ],
    [
      "edges exceed total (edges.length > total)",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: 1,
                pageInfo: { hasNextPage: false },
                edges: [
                  { listItem: toLightNode(makeTitle(1)) },
                  { listItem: toLightNode(makeTitle(2)) },
                ],
              },
            },
          },
        }),
    ],
    [
      "unconfirmed visibility",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "UNLISTED" },
              titleListItemSearch: {
                total: 1,
                pageInfo: { hasNextPage: false },
                edges: [{ listItem: toLightNode(makeTitle(1)) }],
              },
            },
          },
        }),
    ],
    [
      "non-FORBIDDEN GraphQL error (must fallback, not throw not_found)",
      () =>
        HttpResponse.json({
          data: { list: null },
          errors: [
            {
              message: "Max first exceeded",
              extensions: { code: "BAD_USER_INPUT" },
            },
          ],
        }),
    ],
    [
      "HTTP 400 response (must fallback, not throw not_found)",
      () => new Response("Bad Request", { status: 400 }),
    ],
    ["HTTP 429 response", () => new Response("Rate Limited", { status: 429 })],
    ["HTTP 503 response", () => new Response("Unavailable", { status: 503 })],
    [
      "malformed data missing expected list field",
      () => HttpResponse.json({ data: {} }),
    ],
    [
      "malformed edge with null listItem",
      () =>
        HttpResponse.json({
          data: {
            list: {
              id: "ls1",
              visibility: { id: "PUBLIC" },
              titleListItemSearch: {
                total: 1,
                pageInfo: { hasNextPage: false },
                edges: [{ listItem: null }],
              },
            },
          },
        }),
    ],
  ])("falls back cleanly to null on %s", async (_label, respond) => {
    let calls = 0;
    server.use(
      http.post(GRAPHQL_ENDPOINT, () => {
        calls += 1;
        return respond();
      }),
    );

    await expect(
      readImdbSortedPage(
        "ls123456",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      ),
    ).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  it("falls back to null when hydration drops a winner, mismatches type, or mismatches active sort/tieBreak fields", async () => {
    const titles = [
      makeTitle(1, { titleType: { text: "Movie" } }),
      makeTitle(2, { titleType: { text: "Movie" } }),
    ];

    serveImdb(titles, {
      mutateHydrated: (title) => (title.id === titles[1].id ? null : title),
    });
    await expect(
      readImdbSortedPage(
        "ls2001",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      ),
    ).resolves.toBeNull();

    serveImdb(titles, {
      mutateHydrated: (title) =>
        title.id === titles[0].id ? { ...title, titleText: null } : title,
    });
    await expect(
      readImdbSortedPage(
        "ls2002",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      ),
    ).resolves.toBeNull();

    serveImdb(titles, {
      mutateHydrated: (title) =>
        title.id === titles[0].id
          ? { ...title, titleType: { text: "TV Series" } }
          : title,
    });
    await expect(
      readImdbSortedPage(
        "ls2003",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      ),
    ).resolves.toBeNull();

    serveImdb(titles, {
      mutateHydrated: (title) =>
        title.id === titles[0].id
          ? { ...title, ratingsSummary: { aggregateRating: 9.9 } }
          : title,
    });
    await expect(
      readImdbSortedPage(
        "ls2004",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      ),
    ).resolves.toBeNull();

    serveImdb(titles, {
      mutateHydrated: (title) =>
        title.id === titles[0].id
          ? { ...title, titleText: { text: "Changed Title" } }
          : title,
    });
    await expect(
      readImdbSortedPage(
        "ls2005",
        "movie",
        {
          by: "released",
          order: "desc",
          tieBreak: { by: "title", order: "asc" },
        },
        "g",
      ),
    ).resolves.toBeNull();
  });

  it("coalesces concurrent in-flight index and hydration requests without caching authorizations after completion", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => makeTitle(i));
    const releaseIndex = Promise.withResolvers<void>();
    const releaseHydrate = Promise.withResolvers<void>();
    const sent: GraphQLRequest[] = [];
    let isPrivate = false;

    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        sent.push(parsed);

        if (parsed.operationName === "ListSortIndex") {
          await releaseIndex.promise;
          if (isPrivate) {
            return HttpResponse.json({
              data: {
                list: {
                  id: "ls555",
                  visibility: { id: "PRIVATE" },
                  titleListItemSearch: {
                    total: 0,
                    pageInfo: { hasNextPage: false },
                    edges: [],
                  },
                },
              },
            });
          }
          return HttpResponse.json({
            data: {
              list: {
                id: "ls555",
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: titles.length,
                  pageInfo: { hasNextPage: false },
                  edges: titles.map((t) => ({
                    listItem: toLightNode(t, parsed.query),
                  })),
                },
              },
            },
          });
        }

        if (parsed.operationName === "TitlesById") {
          await releaseHydrate.promise;
          const ids = z.array(z.string()).parse(parsed.variables.ids);
          const map = new Map(titles.map((t) => [t.id, t]));
          return HttpResponse.json({
            data: { titles: ids.map((id) => map.get(id) ?? null) },
          });
        }

        throw new Error(`Unexpected ${parsed.operationName}`);
      }),
    );

    const reqA = readImdbSortedPage(
      "ls555",
      "movie",
      { by: "title", order: "asc" },
      "g",
    );
    const reqB = readImdbSortedPage(
      "ls555",
      "movie",
      { by: "title", order: "desc" },
      "g",
    );
    const reqC = readImdbSortedPage(
      "ls555",
      "series",
      { by: "rating", order: "desc" },
      "g",
    );

    releaseIndex.resolve();
    releaseHydrate.resolve();
    const [pageA, pageB, pageC] = await Promise.all([reqA, reqB, reqC]);

    expect(pageA?.metas.map((m) => m.id)).toEqual(
      pageB?.metas.map((m) => m.id).toReversed(),
    );
    expect(pageC?.metas.every((m) => m.type === "series")).toBe(true);
    const indexRequests = sent.filter(
      (req) => req.operationName === "ListSortIndex",
    );
    expect(indexRequests).toHaveLength(1);
    const selection = extractTitleSelection(indexRequests[0].query);
    expect(selection).toContain("titleText");
    expect(selection).toContain("ratingsSummary");
    expect(selection).not.toContain("releaseYear");
    expect(selection).not.toContain("releaseDate");
    expect(selection).not.toContain("runtime");
    expect(
      sent.filter((req) => req.operationName === "TitlesById"),
    ).toHaveLength(2);

    isPrivate = true;
    await expect(
      readImdbSortedPage("ls555", "movie", { by: "title", order: "asc" }, "g"),
    ).rejects.toMatchObject({ reason: "private" });
    expect(
      sent.filter((req) => req.operationName === "ListSortIndex"),
    ).toHaveLength(2);
  });

  it("reuses an already in-flight index when fields are covered and batches disjoint mid-flight needs", async () => {
    const titles = Array.from({ length: 30 }, (_, i) => makeTitle(i));
    const firstIndexStarted = Promise.withResolvers<void>();
    const releaseFirstIndex = Promise.withResolvers<void>();
    const secondIndexStarted = Promise.withResolvers<void>();
    const releaseSecondIndex = Promise.withResolvers<void>();
    const indexRequests: GraphQLRequest[] = [];

    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        if (parsed.operationName === "ListSortIndex") {
          indexRequests.push(parsed);
          if (indexRequests.length === 1) {
            firstIndexStarted.resolve();
            await releaseFirstIndex.promise;
          } else {
            secondIndexStarted.resolve();
            await releaseSecondIndex.promise;
          }
          return HttpResponse.json({
            data: {
              list: {
                id: "ls556",
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: titles.length,
                  pageInfo: { hasNextPage: false },
                  edges: titles.map((t) => ({
                    listItem: toLightNode(t, parsed.query),
                  })),
                },
              },
            },
          });
        }
        const ids = z.array(z.string()).parse(parsed.variables.ids);
        const map = new Map(titles.map((t) => [t.id, t]));
        return HttpResponse.json({
          data: { titles: ids.map((id) => map.get(id) ?? null) },
        });
      }),
    );

    const reqRatingDesc = readImdbSortedPage(
      "ls556",
      "movie",
      { by: "rating", order: "desc" },
      "g",
    );
    await firstIndexStarted.promise;

    const reqRatingAsc = readImdbSortedPage(
      "ls556",
      "movie",
      { by: "rating", order: "asc" },
      "g",
    );
    const reqAddedAt = readImdbSortedPage(
      "ls556",
      "series",
      { by: "added_at", order: "desc" },
      "g",
    );
    const reqRandom = readImdbSortedPage(
      "ls556",
      "movie",
      { by: "random", order: "asc" },
      "seed-1",
    );

    const reqTitle = readImdbSortedPage(
      "ls556",
      "movie",
      { by: "title", order: "asc" },
      "g",
    );
    const reqYear = readImdbSortedPage(
      "ls556",
      "series",
      { by: "year", order: "desc" },
      "g",
    );
    await secondIndexStarted.promise;

    releaseFirstIndex.resolve();
    releaseSecondIndex.resolve();
    const [p1, p2, p3, p4, p5, p6] = await Promise.all([
      reqRatingDesc,
      reqRatingAsc,
      reqAddedAt,
      reqRandom,
      reqTitle,
      reqYear,
    ]);

    expect([p1, p2, p3, p4, p5, p6].every((page) => page !== null)).toBe(true);
    expect(indexRequests).toHaveLength(2);

    const firstSelection = extractTitleSelection(indexRequests[0].query);
    expect(firstSelection).toContain("ratingsSummary");
    expect(firstSelection).not.toContain("titleText");
    expect(firstSelection).not.toContain("releaseYear");

    const secondSelection = extractTitleSelection(indexRequests[1].query);
    expect(secondSelection).toContain("titleText");
    expect(secondSelection).toContain("releaseYear");
    expect(secondSelection).not.toContain("ratingsSummary");
    expect(secondSelection).not.toContain("releaseDate");
    expect(secondSelection).not.toContain("runtime");
  });

  it("propagates revocation to all coalesced callers and skips aborted pre-flush callers", async () => {
    const sent: GraphQLRequest[] = [];
    const title = makeTitle(1, { titleType: { text: "Movie" } });
    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        sent.push(parsed);
        if (parsed.operationName === "ListSortIndex") {
          if (parsed.variables.listId === "ls557") {
            return HttpResponse.json({
              data: { list: null },
              errors: [
                { message: "Forbidden", extensions: { code: "FORBIDDEN" } },
              ],
            });
          }
          return HttpResponse.json({
            data: {
              list: {
                id: String(parsed.variables.listId),
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: 1,
                  pageInfo: { hasNextPage: false },
                  edges: [{ listItem: toLightNode(title, parsed.query) }],
                },
              },
            },
          });
        }
        return HttpResponse.json({ data: { titles: [title] } });
      }),
    );

    const revokedA = readImdbSortedPage(
      "ls557",
      "movie",
      { by: "title", order: "asc" },
      "g",
    );
    const revokedB = readImdbSortedPage(
      "ls557",
      "series",
      { by: "rating", order: "desc" },
      "g",
    );
    await expect(revokedA).rejects.toMatchObject({ reason: "private" });
    await expect(revokedB).rejects.toMatchObject({ reason: "private" });
    expect(sent).toHaveLength(1);

    const soloAbort = new AbortController();
    const soloPromise = withReadPriority(
      "interactive",
      () =>
        readImdbSortedPage(
          "ls558",
          "movie",
          { by: "rating", order: "desc" },
          "g",
        ),
      readQueue({ maxWaitMs: 5_000 }, soloAbort.signal),
    );
    soloAbort.abort();
    await expect(soloPromise).resolves.toBeNull();
    await Promise.resolve();
    expect(sent).toHaveLength(1);

    const dropAbort = new AbortController();
    const dropped = withReadPriority(
      "interactive",
      () =>
        readImdbSortedPage(
          "ls559",
          "movie",
          { by: "rating", order: "desc" },
          "g",
        ),
      readQueue({ maxWaitMs: 5_000 }, dropAbort.signal),
    );
    const kept = readImdbSortedPage(
      "ls559",
      "movie",
      { by: "title", order: "asc" },
      "g",
    );
    dropAbort.abort();

    await expect(dropped).resolves.toBeNull();
    const keptResult = await kept;
    expect(keptResult?.metas.map((m) => m.id)).toEqual([title.id]);
    const ls559Index = sent.find(
      (req) =>
        req.operationName === "ListSortIndex" &&
        req.variables.listId === "ls559",
    );
    expect(ls559Index).toBeDefined();
    if (!ls559Index) throw new Error("Expected ListSortIndex for ls559");
    const ls559Selection = extractTitleSelection(ls559Index.query);
    expect(ls559Selection).toContain("titleText");
    expect(ls559Selection).not.toContain("ratingsSummary");
  });

  it("bounds concurrent in-flight index and hydration entries while still coalescing existing keys", async () => {
    const release = Promise.withResolvers<void>();
    const allIndexesStarted = Promise.withResolvers<void>();
    const indexCalls: string[] = [];

    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        if (parsed.operationName === "ListSortIndex") {
          const listId = String(parsed.variables.listId);
          indexCalls.push(listId);
          if (indexCalls.length === IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES) {
            allIndexesStarted.resolve();
          }
          await release.promise;
          const title = makeTitle(Number(listId.slice(2)), {
            titleType: { text: "Movie" },
          });
          return HttpResponse.json({
            data: {
              list: {
                id: listId,
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: 1,
                  pageInfo: { hasNextPage: false },
                  edges: [{ listItem: toLightNode(title, parsed.query) }],
                },
              },
            },
          });
        }
        const ids = z.array(z.string()).parse(parsed.variables.ids);
        return HttpResponse.json({
          data: {
            titles: ids.map((id) =>
              makeTitle(Number(id.slice(2)) - 1_000_000, {
                titleType: { text: "Movie" },
              }),
            ),
          },
        });
      }),
    );

    const inflight = Array.from(
      { length: IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES },
      (_, i) =>
        readImdbSortedPage(
          `ls${1000 + i}`,
          "movie",
          { by: "rating", order: "desc" },
          "g",
        ),
    );
    try {
      const coalesced = readImdbSortedPage(
        "ls1000",
        "movie",
        { by: "title", order: "asc" },
        "g",
      );
      const overflow = await readImdbSortedPage(
        "ls999999",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      );

      expect(overflow).toBeNull();
      await allIndexesStarted.promise;
      expect(indexCalls).toHaveLength(IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES);

      const coveredWhileFull = readImdbSortedPage(
        "ls1001",
        "movie",
        { by: "added_at", order: "desc" },
        "g",
      );
      const disjointWhileFull = await readImdbSortedPage(
        "ls1001",
        "movie",
        { by: "title", order: "asc" },
        "g",
      );
      expect(disjointWhileFull).toBeNull();

      release.resolve();
      const results = await Promise.all([
        ...inflight,
        coalesced,
        coveredWhileFull,
      ]);
      expect(results.every((page) => page?.metas.length === 1)).toBe(true);
    } finally {
      release.resolve();
    }

    const releaseHydrations = Promise.withResolvers<void>();
    let waveReady = Promise.withResolvers<void>();
    let waveTarget = 0;
    const hydrateIndexCalls: string[] = [];
    const hydrateCalls: string[][] = [];
    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        if (parsed.operationName === "ListSortIndex") {
          const listId = String(parsed.variables.listId);
          hydrateIndexCalls.push(listId);
          if (hydrateIndexCalls.length === waveTarget) {
            waveReady.resolve();
          }
          const id = Number(listId.slice(2));
          const title = makeTitle(id, { titleType: { text: "Movie" } });
          return HttpResponse.json({
            data: {
              list: {
                id: listId,
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: 1,
                  pageInfo: { hasNextPage: false },
                  edges: [{ listItem: toLightNode(title, parsed.query) }],
                },
              },
            },
          });
        }
        const ids = z.array(z.string()).parse(parsed.variables.ids);
        hydrateCalls.push(ids);
        await releaseHydrations.promise;
        return HttpResponse.json({
          data: {
            titles: ids.map((id) =>
              makeTitle(Number(id.slice(2)) - 1_000_000, {
                titleType: { text: "Movie" },
              }),
            ),
          },
        });
      }),
    );

    const hydrations: Promise<
      Awaited<ReturnType<typeof readImdbSortedPage>>
    >[] = [];
    try {
      for (
        let offset = 0;
        offset < IMDB_SORTED_PAGE_MAX_IN_FLIGHT_HYDRATIONS;
        offset += IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES
      ) {
        const batchSize = Math.min(
          IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES,
          IMDB_SORTED_PAGE_MAX_IN_FLIGHT_HYDRATIONS - offset,
        );
        waveTarget = offset + batchSize;
        waveReady = Promise.withResolvers<void>();
        for (let i = 0; i < batchSize; i += 1) {
          hydrations.push(
            readImdbSortedPage(
              `ls${5000 + offset + i}`,
              "movie",
              { by: "rating", order: "desc" },
              "g",
            ),
          );
        }
        await waveReady.promise;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const overflowHydration = await readImdbSortedPage(
        "ls99999",
        "movie",
        { by: "rating", order: "desc" },
        "g",
      );
      expect(overflowHydration).toBeNull();

      releaseHydrations.resolve();
      const hydrationResults = await Promise.all(hydrations);
      expect(hydrationResults.every((page) => page?.metas.length === 1)).toBe(
        true,
      );
      expect(hydrateCalls).toHaveLength(
        IMDB_SORTED_PAGE_MAX_IN_FLIGHT_HYDRATIONS,
      );
    } finally {
      releaseHydrations.resolve();
    }
  });

  it("isolates one caller's abort signal from another caller sharing the in-flight read", async () => {
    const release = Promise.withResolvers<void>();
    const title = makeTitle(1, { titleType: { text: "Movie" } });
    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        if (parsed.operationName === "ListSortIndex") {
          await release.promise;
          return HttpResponse.json({
            data: {
              list: {
                id: "ls777",
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: 1,
                  pageInfo: { hasNextPage: false },
                  edges: [{ listItem: toLightNode(title, parsed.query) }],
                },
              },
            },
          });
        }
        return HttpResponse.json({ data: { titles: [title] } });
      }),
    );

    const callerA = new AbortController();
    const promiseA = withReadPriority(
      "interactive",
      () =>
        readImdbSortedPage(
          "ls777",
          "movie",
          { by: "title", order: "asc" },
          "g",
        ),
      readQueue({ maxWaitMs: 5_000 }, callerA.signal),
    );
    const promiseB = readImdbSortedPage(
      "ls777",
      "movie",
      { by: "title", order: "asc" },
      "g",
    );

    callerA.abort();
    await expect(promiseA).resolves.toBeNull();

    release.resolve();
    const resultB = await promiseB;
    expect(resultB?.metas.map((m) => m.id)).toEqual([title.id]);
  });

  it("skips TitlesById when the caller aborts as the index finishes", async () => {
    const caller = new AbortController();
    const title = makeTitle(1, { titleType: { text: "Movie" } });
    const sent: string[] = [];
    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        sent.push(parsed.operationName);
        if (parsed.operationName === "ListSortIndex") {
          caller.abort();
          return HttpResponse.json({
            data: {
              list: {
                id: "ls778",
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: 1,
                  pageInfo: { hasNextPage: false },
                  edges: [{ listItem: toLightNode(title, parsed.query) }],
                },
              },
            },
          });
        }
        return HttpResponse.json({ data: { titles: [title] } });
      }),
    );

    const page = await withReadPriority(
      "interactive",
      () =>
        readImdbSortedPage(
          "ls778",
          "movie",
          { by: "title", order: "asc" },
          "g",
        ),
      readQueue({ maxWaitMs: 5_000 }, caller.signal),
    );
    expect(page).toBeNull();
    expect(sent).toEqual(["ListSortIndex"]);
  });

  it("times out cleanly and returns null when index or TitlesById stalls", async () => {
    vi.useFakeTimers();

    server.use(http.post(GRAPHQL_ENDPOINT, () => new Promise(() => undefined)));
    const indexTimeoutPromise = readImdbSortedPage(
      "ls8001",
      "movie",
      { by: "rating", order: "desc" },
      "g",
    );
    await vi.advanceTimersByTimeAsync(IMDB_SORTED_PAGE_INDEX_TIMEOUT_MS + 10);
    await expect(indexTimeoutPromise).resolves.toBeNull();

    const title = makeTitle(1, { titleType: { text: "Movie" } });
    server.use(
      http.post(GRAPHQL_ENDPOINT, async ({ request }) => {
        const parsed = graphqlRequestSchema.parse(await request.json());
        if (parsed.operationName === "ListSortIndex") {
          return HttpResponse.json({
            data: {
              list: {
                id: "ls8002",
                visibility: { id: "PUBLIC" },
                titleListItemSearch: {
                  total: 1,
                  pageInfo: { hasNextPage: false },
                  edges: [{ listItem: toLightNode(title, parsed.query) }],
                },
              },
            },
          });
        }
        return new Promise(() => undefined);
      }),
    );

    const hydrateTimeoutPromise = readImdbSortedPage(
      "ls8002",
      "movie",
      { by: "rating", order: "desc" },
      "g",
    );
    await vi.advanceTimersByTimeAsync(IMDB_SORTED_PAGE_HYDRATE_TIMEOUT_MS + 10);
    await expect(hydrateTimeoutPromise).resolves.toBeNull();
  });
});
