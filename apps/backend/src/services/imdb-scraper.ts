import { timeCatalogCall } from "../lib/catalog-timing";
import {
  FACEBOOK_EXTERNAL_HIT_USER_AGENT,
  IMDB_RATINGS_REF_PATTERN,
} from "@stremlist/shared/constants";
import { CHART_BY_ID, isChartId } from "@stremlist/shared/imdb-charts";
import type { ChartEntry } from "@stremlist/shared/imdb-charts";
import type { StremioMeta, CatalogData } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { limitConcurrency } from "../lib/concurrency";
import {
  ReversePageUnsupportedError,
  SourceUnavailableError,
  type ProviderContext,
  type SourcePage,
} from "../providers/types";
import { currentReadQueue } from "../providers/read-priority";
import { HttpError } from "../providers/http";

const GRAPHQL_ENDPOINT = "https://api.graphql.imdb.com/";
const GRAPHQL_CLIENT_NAME = "imdb-next-desktop";

export const IMDB_LIST_PAGE_SIZE = 750;
export const FIRST_CATALOG_PAGE_SIZE = 400;
const REVERSE_LIST_ORDER = { by: "LIST_ORDER", order: "DESC" };
const IMDB_CURSOR_WINDOW_SIZE = 10_000;
const MAX_ITEMS = 15_000;
const MAX_RATINGS = IMDB_CURSOR_WINDOW_SIZE;

function pagesFor(maxItems: number) {
  return (
    Math.floor(maxItems / IMDB_CURSOR_WINDOW_SIZE) *
      Math.ceil(IMDB_CURSOR_WINDOW_SIZE / IMDB_LIST_PAGE_SIZE) +
    Math.ceil((maxItems % IMDB_CURSOR_WINDOW_SIZE) / IMDB_LIST_PAGE_SIZE)
  );
}

function getPageSize(itemsFetched: number, targetItems: number) {
  const remaining = targetItems - itemsFetched;
  const cursorWindowRemaining =
    IMDB_CURSOR_WINDOW_SIZE - (itemsFetched % IMDB_CURSOR_WINDOW_SIZE);
  return Math.min(IMDB_LIST_PAGE_SIZE, remaining, cursorWindowRemaining);
}

const LIGHT_TITLE_FRAGMENT = `
  id
  titleText { text }
  titleType { text }
  releaseYear { year }
  releaseDate { year month day }
  ratingsSummary { aggregateRating }
  runtime { seconds }
`;

const TITLE_FRAGMENT = `
  ${LIGHT_TITLE_FRAGMENT}
  titleGenres { genres { genre { text } } }
  plot { plotText { plainText } }
  primaryImage { url }
  principalCredits {
    category { id }
    credits(limit: 5) {
      name { nameText { text } }
    }
  }
`;

export const IMDB_SORT_INDEX_LIMIT = IMDB_CURSOR_WINDOW_SIZE;
const SORT_INDEX_PAGE_SIZE = 1_000;

const SORT_SELECTION = {
  title: "titleText { text }",
  year: "releaseYear { year }",
  released: "releaseDate { year month day }",
  rating: "ratingsSummary { aggregateRating }",
  runtime: "runtime { seconds }",
};
export type ImdbSortIndexField = keyof typeof SORT_SELECTION;

function buildSortIndexQuery(
  isList: boolean,
  fields: readonly ImdbSortIndexField[],
) {
  const signature = isList
    ? "ListSortIndex($listId: ID!, $first: Int!, $after: String)"
    : "WatchListSortIndex($urConst: ID!, $first: Int!, $after: String)";
  const list = isList
    ? "list(id: $listId)"
    : "predefinedList(classType: WATCH_LIST, userId: $urConst)";
  return `query ${signature} {
    ${list} {
      id
      visibility { id }
      titleListItemSearch(first: $first, after: $after) {
        total
        pageInfo { hasNextPage endCursor }
        edges {
          listItem: title { id titleType { text } ${fields.map((field) => SORT_SELECTION[field]).join(" ")} }
        }
      }
    }
  }`;
}

const WATCHLIST_QUERY = `
  query WatchListPage($urConst: ID!, $first: Int!, $after: String, $sort: TitleListSearchSort) {
    predefinedList(classType: WATCH_LIST, userId: $urConst) {
      id
      visibility { id }
      titleListItemSearch(first: $first, after: $after, sort: $sort) {
        total
        pageInfo { hasNextPage endCursor }
        edges {
          node { createdDate }
          listItem: title { ${TITLE_FRAGMENT} }
        }
      }
    }
  }
`;

const LIST_QUERY = `
  query ListPage($listId: ID!, $first: Int!, $after: String, $sort: TitleListSearchSort) {
    list(id: $listId) {
      id
      name { originalText }
      visibility { id }
      titleListItemSearch(first: $first, after: $after, sort: $sort) {
        total
        pageInfo { hasNextPage endCursor }
        edges {
          node { createdDate }
          listItem: title { ${TITLE_FRAGMENT} }
        }
      }
    }
  }
`;

const RATINGS_QUERY = `
  query UserRatings($userId: ID!, $first: Int!, $after: String) {
    advancedTitleSearch(
      first: $first
      after: $after
      constraints: {
        singleUserRatingConstraint: { filterType: INCLUDE, userId: $userId }
      }
      sort: { sortBy: SINGLE_USER_RATING_DATE, sortOrder: DESC }
    ) {
      total
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          title {
            ${TITLE_FRAGMENT}
            userRating(userId: $userId) { date }
          }
        }
      }
    }
  }
`;

const VALIDATE_RATINGS_QUERY = `
  query ValidateRatings($userId: ID!) {
    advancedTitleSearch(
      first: 1
      constraints: {
        singleUserRatingConstraint: { filterType: INCLUDE, userId: $userId }
      }
    ) {
      total
    }
  }
`;

function buildChartTitlesQuery(chartType: string) {
  return `
    query ChartTitles($first: Int!, $after: String) {
      chartTitles(chart: { chartType: ${chartType} }, first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges {
          node { ${TITLE_FRAGMENT} }
        }
      }
    }
  `;
}

const BOX_OFFICE_QUERY = `
  query BoxOffice {
    topGrossingReleases(
      first: 10
      filter: {
        timeWindow: { timeWindowPeriod: LATEST_WEEKEND }
        topGrossingReleasesArea: { boxOfficeArea: "XDOM" }
      }
    ) {
      edges {
        node {
          release {
            titles { ${TITLE_FRAGMENT} }
          }
        }
      }
    }
  }
`;

function buildComingSoonQuery(comingSoonType: string, date: string) {
  return `
    query ComingSoon($first: Int!) {
      comingSoon(
        comingSoonType: ${comingSoonType}
        releasingOnOrAfter: "${date}"
        first: $first
      ) {
        edges {
          node { ${TITLE_FRAGMENT} }
        }
      }
    }
  `;
}

const VALIDATE_LIST_QUERY = (includeSize = false) => `
  query ValidateList($listId: ID!) {
    list(id: $listId) {
      id
      visibility { id }
      ${includeSize ? "titleListItemSearch(first: 1) { total }" : ""}
    }
  }
`;

const textSchema = z.object({ text: z.string().nullish() }).nullish();

const lightTitleNodeSchema = z.object({
  id: z.string(),
  titleText: textSchema,
  titleType: textSchema,
  releaseYear: z.object({ year: z.number().nullish() }).nullish(),
  releaseDate: z
    .object({
      year: z.number().nullish(),
      month: z.number().nullish(),
      day: z.number().nullish(),
    })
    .nullish(),
  ratingsSummary: z.object({ aggregateRating: z.number().nullish() }).nullish(),
  runtime: z.object({ seconds: z.number().nullish() }).nullish(),
});

const titleNodeSchema = lightTitleNodeSchema.extend({
  titleGenres: z
    .object({
      genres: z.array(z.object({ genre: textSchema })).nullish(),
    })
    .nullish(),
  plot: z
    .object({
      plotText: z.object({ plainText: z.string().nullish() }).nullish(),
    })
    .nullish(),
  primaryImage: z.object({ url: z.string().nullish() }).nullish(),
  principalCredits: z
    .array(
      z.object({
        category: z.object({ id: z.string().nullish() }).nullish(),
        credits: z
          .array(
            z.object({
              name: z.object({ nameText: textSchema }).nullish(),
            }),
          )
          .nullish(),
      }),
    )
    .nullish(),
});
type TitleNode = z.infer<typeof titleNodeSchema>;

const pageInfoSchema = z.object({
  hasNextPage: z.boolean().nullish(),
  endCursor: z.string().nullish(),
});

const lightListSchema = z.object({
  id: z.string().nullish(),
  visibility: z.object({ id: z.string().nullish() }).nullish(),
  titleListItemSearch: z
    .object({
      total: z.number().int().nonnegative().nullish(),
      pageInfo: pageInfoSchema.nullish(),
      edges: z.array(z.unknown()).nullish(),
    })
    .nullish(),
});

const graphqlErrorsSchema = z
  .array(
    z.object({
      message: z.string().nullish(),
      extensions: z.object({ code: z.string().nullish() }).nullish(),
      path: z.array(z.union([z.string(), z.number()])).nullish(),
    }),
  )
  .nullish();

const lightGraphqlResponseSchema = z.object({
  data: z
    .object({
      predefinedList: lightListSchema.nullish(),
      list: lightListSchema.nullish(),
    })
    .nullish(),
  errors: graphqlErrorsSchema,
});

const imdbEdgeSchema = z.object({
  node: z.object({ createdDate: z.string().nullish() }).nullish(),
  listItem: titleNodeSchema,
});
type ImdbEdge = z.infer<typeof imdbEdgeSchema>;

const titleListItemSearchSchema = z.object({
  total: z.number().nullish(),
  pageInfo: pageInfoSchema.nullish(),
  edges: z.array(imdbEdgeSchema).nullish(),
});

const imdbListSchema = z.object({
  id: z.string().nullish(),
  name: z.object({ originalText: z.string().nullish() }).nullish(),
  visibility: z.object({ id: z.string().nullish() }).nullish(),
  titleListItemSearch: titleListItemSearchSchema.nullish(),
});

const ratedTitleSchema = titleNodeSchema.extend({
  userRating: z.object({ date: z.string().nullish() }).nullish(),
});

const graphqlResponseSchema = z.object({
  data: z
    .object({
      predefinedList: imdbListSchema.nullish(),
      list: imdbListSchema.nullish(),
      advancedTitleSearch: z
        .object({
          total: z.number().nullish(),
          pageInfo: pageInfoSchema.nullish(),
          edges: z
            .array(
              z.object({
                node: z.object({ title: ratedTitleSchema.nullish() }).nullish(),
              }),
            )
            .nullish(),
        })
        .nullish(),
      chartTitles: z
        .object({
          pageInfo: pageInfoSchema.nullish(),
          edges: z.array(z.object({ node: titleNodeSchema })).nullish(),
        })
        .nullish(),
      topGrossingReleases: z
        .object({
          edges: z
            .array(
              z.object({
                node: z.object({
                  release: z
                    .object({ titles: z.array(titleNodeSchema).nullish() })
                    .nullish(),
                }),
              }),
            )
            .nullish(),
        })
        .nullish(),
      comingSoon: z
        .object({
          edges: z.array(z.object({ node: titleNodeSchema })).nullish(),
        })
        .nullish(),
      titles: z.array(titleNodeSchema.nullable()).nullish(),
    })
    .nullish(),
  errors: graphqlErrorsSchema,
});
type GraphQLResponse = z.infer<typeof graphqlResponseSchema>;

interface ProcessedItem {
  id: string;
  title: string | null;
  type: string | null;
  year: number | null;
  released?: string;
  rating: number | null;
  genres: string[];
  plot: string | null;
  image_url: string | null;
  runtime_seconds: number | null;
  directors: string[];
  cast: string[];
}

export const ERROR_NOT_FOUND =
  "Could not find an IMDb watchlist for this ID. Please check and try again.";
export const ERROR_PRIVATE =
  "This IMDb watchlist is private. Please make your watchlist public in your IMDb settings.";

const ERROR_LIST_NOT_FOUND =
  "Could not find an IMDb list for this ID. Please check and try again.";
const ERROR_LIST_PRIVATE =
  "This IMDb list is private. Please ask the list owner to make it public.";

const ERROR_RATINGS_NOT_FOUND =
  "Could not find the IMDb ratings of this user. Please check and try again.";
const ERROR_RATINGS_PRIVATE =
  "These IMDb ratings are private. Please make your ratings public in your IMDb settings.";

/**
 * Classify a thrown fetch error as an expected user-state (private list /
 * not-found) vs. something else (transient/unknown → null). Kept next to the
 * message constants so the mapping has a single source of truth.
 */
export function classifyImdbError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (
    message === ERROR_PRIVATE ||
    message === ERROR_LIST_PRIVATE ||
    message === ERROR_RATINGS_PRIVATE
  ) {
    return "private";
  }
  if (
    message === ERROR_NOT_FOUND ||
    message === ERROR_LIST_NOT_FOUND ||
    message === ERROR_RATINGS_NOT_FOUND
  ) {
    return "not_found";
  }
  return null;
}

function hasForbiddenError(errors: GraphQLResponse["errors"]) {
  return errors?.some((e) => e.extensions?.code === "FORBIDDEN") ?? false;
}

const TRANSIENT_GRAPHQL_ERROR_CODES = new Set([
  "INTERNAL_SERVER_ERROR",
  "SERVICE_UNAVAILABLE",
  "SERVICE_UNAVAILABLE_ERROR",
  "TOO_MANY_REQUESTS",
  "RATE_LIMITED",
  "THROTTLED",
  "TIMEOUT",
  "GATEWAY_TIMEOUT",
  "UNAVAILABLE",
]);

function isTransientGraphQLError(errors: GraphQLResponse["errors"]) {
  return (
    errors?.some((e) => {
      const code = e.extensions?.code;
      return code != null && TRANSIENT_GRAPHQL_ERROR_CODES.has(code);
    }) ?? false
  );
}

function formatImdbGraphQLError(
  label: string,
  errors: NonNullable<GraphQLResponse["errors"]>,
) {
  const detail = errors
    .map((e) => {
      const code = e.extensions?.code;
      const msg = e.message?.trim();
      if (code && msg) return `${code}: ${msg}`;
      return code || msg || "unknown error";
    })
    .join("; ");
  return `${label} failed with an IMDb GraphQL error (${detail}).`;
}

type PublicListInspection<T> =
  | { status: "public"; list: T }
  | { status: "private" }
  | { status: "not_found" }
  | { status: "graphql_error"; errors: NonNullable<GraphQLResponse["errors"]> }
  | { status: "incomplete"; detail: string };

function inspectPublicListPayload<
  T extends { visibility?: { id?: string | null } | null },
>(
  json: {
    data?: Record<string, unknown> | null;
    errors?: GraphQLResponse["errors"];
  },
  list: T | null | undefined,
) {
  if (list?.visibility?.id === "PRIVATE" || hasForbiddenError(json.errors)) {
    return { status: "private" } satisfies PublicListInspection<T>;
  }
  if (json.errors?.length) {
    if (
      list === null &&
      json.errors.every(
        ({ extensions, path }) =>
          extensions?.code === "RESOURCE_NOT_FOUND" &&
          path?.length === 2 &&
          (path[0] === "list" || path[0] === "predefinedList") &&
          json.data?.[path[0]] === null &&
          (path[1] === "id" || path[1] === "visibility"),
      ) &&
      json.errors.some(({ path }) => path?.[1] === "id")
    )
      return { status: "not_found" } satisfies PublicListInspection<T>;
    if (
      list === null &&
      json.errors.every(
        (error) =>
          error.extensions?.code === "BAD_USER_INPUT" &&
          /Value '(?:ur|ls)\d+' at '(?:requestingUserId|userId|listId)'/u.test(
            error.message ?? "",
          ),
      )
    )
      return { status: "not_found" } satisfies PublicListInspection<T>;
    return {
      status: "graphql_error",
      errors: json.errors,
    } satisfies PublicListInspection<T>;
  }
  if (!json.data || list === undefined) {
    return {
      status: "incomplete",
      detail: "missing list data",
    } satisfies PublicListInspection<T>;
  }
  if (list === null) {
    return { status: "not_found" } satisfies PublicListInspection<T>;
  }
  if (list.visibility?.id !== "PUBLIC") {
    return {
      status: "incomplete",
      detail: `ambiguous visibility (${list.visibility?.id ?? "missing"})`,
    } satisfies PublicListInspection<T>;
  }
  return { status: "public", list } satisfies PublicListInspection<T>;
}

function requestImdb(
  operationName: string,
  query: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return timeCatalogCall("imdb", async () => {
    const response = await fetch(GRAPHQL_ENDPOINT, {
      signal,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-imdb-client-name": GRAPHQL_CLIENT_NAME,
      },
      body: JSON.stringify({ operationName, query, variables }),
    });
    if (variables.sort && response.status === 400)
      throw new ReversePageUnsupportedError();
    if (!response.ok)
      throw new HttpError(response.status, "", GRAPHQL_ENDPOINT);
    const body: unknown = await response.json();
    return body;
  });
}

async function queryImdbGraphQL(
  operationName: string,
  query: string,
  variables: Record<string, unknown>,
  signal = currentReadQueue().refreshSignal,
) {
  return graphqlResponseSchema.parse(
    await requestImdb(operationName, query, variables, signal),
  );
}

type ValidationResult =
  | { valid: true; userId: string }
  | { valid: false; reason: "not_found" | "private" };

type ListValidationResult =
  | { valid: true }
  | { valid: false; reason: "not_found" | "private" };

const pHandleCache = new Map<string, string>();

async function resolvePHandle(handle: string) {
  const cached = pHandleCache.get(handle);
  if (cached) {
    return cached;
  }

  const response = await fetch(`https://www.imdb.com/user/${handle}/`, {
    headers: { "User-Agent": FACEBOOK_EXTERNAL_HIT_USER_AGENT },
  });

  if (response.status === 404) {
    throw new Error(ERROR_NOT_FOUND);
  }
  if (!response.ok) {
    throw new HttpError(
      response.status,
      "",
      response.url || "https://www.imdb.com/",
    );
  }

  const body = await response.text();
  const match = /"userId":"(ur\d+)"/.exec(body);
  if (!match) {
    throw new Error(ERROR_NOT_FOUND);
  }

  const canonical = match[1];
  pHandleCache.set(handle, canonical);
  return canonical;
}

export async function normalizeImdbUserId(input: string) {
  if (isChartId(input)) {
    return input;
  }
  const ratings = IMDB_RATINGS_REF_PATTERN.exec(input);
  if (ratings) {
    const userId: string = await normalizeImdbUserId(ratings[1]);
    return `${userId}/ratings`;
  }
  if (!input.startsWith("p.")) {
    return input;
  }
  return resolvePHandle(input);
}

const VALIDATE_QUERY = (includeSize = false) => `
  query ValidateWatchlist($urConst: ID!) {
    predefinedList(classType: WATCH_LIST, userId: $urConst) {
      id
      visibility { id }
      ${includeSize ? "titleListItemSearch(first: 1) { total }" : ""}
    }
  }
`;

type ImdbList = z.infer<typeof imdbListSchema> | null | undefined;

function validationResult(
  label: string,
  json: GraphQLResponse,
  list: ImdbList,
) {
  const inspected = inspectPublicListPayload(json, list);
  switch (inspected.status) {
    case "public":
      return { valid: true } satisfies ListValidationResult;
    case "private":
      return { valid: false, reason: "private" } satisfies ListValidationResult;
    case "not_found":
      return {
        valid: false,
        reason: "not_found",
      } satisfies ListValidationResult;
    case "graphql_error":
      throw new Error(formatImdbGraphQLError(label, inspected.errors));
    case "incomplete":
      throw new Error(
        `${label} returned an incomplete IMDb response (${inspected.detail}).`,
      );
  }
}

export async function validateImdbWatchlist(
  input: string,
  onTitleCount?: ProviderContext["onTitleCount"],
) {
  let userId: string;
  try {
    userId = await normalizeImdbUserId(input);
  } catch (error) {
    if (classifyImdbError(error) === "not_found") {
      return { valid: false, reason: "not_found" } satisfies ValidationResult;
    }
    throw error;
  }

  const json = await queryImdbGraphQL(
    "ValidateWatchlist",
    VALIDATE_QUERY(!!onTitleCount),
    {
      urConst: userId,
    },
  );
  const result = validationResult(
    `Watchlist for ${userId}`,
    json,
    json.data?.predefinedList,
  );
  const total = json.data?.predefinedList?.titleListItemSearch?.total;
  if (result.valid && total != null) onTitleCount?.(userId, total);
  return result.valid
    ? ({ valid: true, userId } satisfies ValidationResult)
    : result;
}

async function readListPages(
  label: string,
  errors: { private: string; notFound: string },
  readPage: (
    first: number,
    after: string | null,
  ) => Promise<{ json: GraphQLResponse; list: ImdbList }>,
  maxItems = MAX_ITEMS,
  cursor?: SourcePage,
  requirePublicVisibility = true,
) {
  const edges: ImdbEdge[] = [];
  let after = cursor?.after ?? null;
  const offset = cursor?.offset ?? 0;
  let targetItems = maxItems;
  let complete = true;
  const truncate = () => {
    complete = false;
    console.warn(
      `${label} exceeded the ${maxItems.toLocaleString("en-US")}-item limit; remaining items truncated.`,
    );
  };

  const maxPages = pagesFor(maxItems) + (cursor ? 1 : 0);
  for (let page = cursor?.index ?? 0; page < maxPages; page++) {
    const first =
      cursor?.index === 0
        ? FIRST_CATALOG_PAGE_SIZE
        : getPageSize(offset + edges.length, targetItems);
    if (first <= 0) break;

    const { json, list } = await readPage(first, after);
    let resolvedList: NonNullable<ImdbList>;
    if (requirePublicVisibility) {
      const inspected = inspectPublicListPayload(json, list);
      switch (inspected.status) {
        case "private":
          throw new Error(errors.private);
        case "not_found":
          throw new Error(errors.notFound);
        case "graphql_error":
          if (cursor?.reverse && !isTransientGraphQLError(inspected.errors)) {
            throw new ReversePageUnsupportedError();
          }
          throw new Error(formatImdbGraphQLError(label, inspected.errors));
        case "incomplete":
          throw new Error(
            `${label} returned an incomplete IMDb response (${inspected.detail}).`,
          );
        case "public":
          resolvedList = inspected.list;
          break;
      }
    } else {
      if (json.errors?.length) {
        if (hasForbiddenError(json.errors)) {
          throw new Error(errors.private);
        }
        throw new Error(formatImdbGraphQLError(label, json.errors));
      }
      if (!json.data || list === undefined) {
        throw new Error(
          `${label} returned an incomplete IMDb response (missing list data).`,
        );
      }
      if (list === null) {
        throw new Error(errors.notFound);
      }
      if (list.visibility?.id === "PRIVATE") {
        throw new Error(errors.private);
      }
      resolvedList = list;
    }

    const search = resolvedList.titleListItemSearch;
    if (!search || !Array.isArray(search.edges)) {
      throw new Error(
        `${label} returned an incomplete IMDb response (missing titleListItemSearch edges).`,
      );
    }
    targetItems = Math.min(search.total ?? maxItems, maxItems);
    const pageInfo = search.pageInfo;
    if (
      cursor?.reverse &&
      (search.total == null ||
        search.total > maxItems ||
        (pageInfo?.hasNextPage
          ? !pageInfo.endCursor || !search.edges.length
          : offset + search.edges.length < search.total))
    )
      throw new ReversePageUnsupportedError();
    if (
      cursor?.total !== undefined &&
      (search.total !== cursor.total ||
        (!pageInfo?.hasNextPage &&
          offset + search.edges.length !== cursor.total))
    ) {
      complete = false;
    }
    const pageCapacity = Math.max(targetItems - offset - edges.length, 0);
    edges.push(...search.edges.slice(0, pageCapacity));

    if (offset + edges.length >= targetItems) {
      if (
        (search.total ?? 0) > maxItems ||
        (targetItems === maxItems && pageInfo?.hasNextPage)
      ) {
        truncate();
      }
      break;
    }
    if (
      pageInfo?.hasNextPage &&
      (!pageInfo.endCursor || !search.edges.length)
    ) {
      throw new Error(
        `${label} returned an incomplete IMDb response (incomplete pagination cursor).`,
      );
    }
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;

    if (page === maxPages - 1) truncate();
    else if (cursor) {
      return {
        items: edges,
        complete: false,
        nextPage: {
          ...cursor,
          total: search.total ?? undefined,
          after,
          offset: offset + edges.length,
          index: page + 1,
        },
      };
    }
  }

  return { items: edges, complete };
}

export async function getImdbWatchlist(input: string, page?: SourcePage) {
  const userId = await normalizeImdbUserId(input);
  return readListPages(
    `Watchlist for ${userId}`,
    { private: ERROR_PRIVATE, notFound: ERROR_NOT_FOUND },
    async (first, after) => {
      const json = await queryImdbGraphQL("WatchListPage", WATCHLIST_QUERY, {
        urConst: userId,
        first,
        after,
        ...(page?.reverse ? { sort: REVERSE_LIST_ORDER } : {}),
      });
      return { json, list: json.data?.predefinedList };
    },
    MAX_ITEMS,
    page,
  );
}

function processWatchlist(edges: ImdbEdge[]) {
  const items: ProcessedItem[] = [];

  for (const edge of edges) {
    const movieData = edge.listItem;

    const item: ProcessedItem = {
      id: movieData.id,
      title: movieData.titleText?.text ?? null,
      type: movieData.titleType?.text ?? null,
      year: movieData.releaseYear?.year ?? null,
      released: releaseDate(movieData.releaseDate),
      rating: movieData.ratingsSummary?.aggregateRating ?? null,
      genres: [],
      plot: movieData.plot?.plotText?.plainText ?? null,
      image_url: movieData.primaryImage?.url ?? null,
      runtime_seconds: movieData.runtime?.seconds ?? null,
      directors: [],
      cast: [],
    };

    if (movieData.titleGenres?.genres) {
      for (const g of movieData.titleGenres.genres) {
        const text = g.genre?.text;
        if (text) {
          item.genres.push(text);
        }
      }
    }

    if (movieData.principalCredits) {
      for (const group of movieData.principalCredits) {
        const categoryId = group.category?.id;
        if (!categoryId) {
          continue;
        }

        for (const credit of group.credits ?? []) {
          const name = credit.name?.nameText?.text;
          if (!name) {
            continue;
          }

          if (categoryId === "director") {
            item.directors.push(name);
          } else if (categoryId === "cast") {
            item.cast.push(name);
          }
        }
      }
    }

    items.push(item);
  }

  return items;
}

function releaseDate(date: TitleNode["releaseDate"]) {
  if (!date?.year || !date.month || !date.day) return undefined;
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day));
  if (
    value.getUTCFullYear() !== date.year ||
    value.getUTCMonth() !== date.month - 1 ||
    value.getUTCDate() !== date.day
  )
    return undefined;
  return value.toISOString();
}

function formatRuntime(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

const MOVIE_TYPES = new Set([
  "Movie",
  "TV Movie",
  "TV Special",
  "Short",
  "TV Short",
  "Video",
]);
const SERIES_TYPES = new Set(["TV Series", "TV Mini Series"]);

function convertToStremioFormat(items: ProcessedItem[]) {
  const metas: StremioMeta[] = [];

  for (const item of items) {
    if (!item.id) {
      continue;
    }

    const isMovie = item.type != null && MOVIE_TYPES.has(item.type);
    const isSeries = item.type != null && SERIES_TYPES.has(item.type);
    if (!isMovie && !isSeries) {
      continue;
    }

    const meta: StremioMeta = {
      id: item.id,
      name: item.title ?? "",
      poster: item.image_url,
      posterShape: "poster",
      type: isMovie ? "movie" : "series",
      genres: item.genres,
      ...(item.released ? { released: item.released } : {}),
      description: item.plot ?? "",
    };

    if (item.rating != null) {
      meta.imdbRating = item.rating.toString();
    }
    if (item.year != null) {
      meta.releaseInfo = item.year.toString();
    }
    if (item.directors.length > 0) {
      meta.director = item.directors;
    }
    if (item.cast.length > 0) {
      meta.cast = item.cast;
    }
    if (item.runtime_seconds != null) {
      meta.runtime = formatRuntime(item.runtime_seconds);
    }

    metas.push(meta);
  }

  return metas;
}

interface ImdbListData extends CatalogData {
  nextPage?: SourcePage;
  complete: boolean;
  addedAt?: Map<string, string>;
}

function addedDates(edges: ImdbEdge[]) {
  const dates = new Map<string, string>();
  for (const edge of edges) {
    const date = edge.node?.createdDate;
    if (date && !dates.has(edge.listItem.id)) dates.set(edge.listItem.id, date);
  }
  return dates;
}

export function isListId(id: string) {
  return id.startsWith("ls");
}

function toMetas(edges: ImdbEdge[], read: string) {
  console.log(`Raw ${read} (${edges.length} items)`);
  const metas = convertToStremioFormat(processWatchlist(edges));
  console.log(`Converted ${metas.length} items to Stremio format`);
  return metas;
}

export async function fetchWatchlist(imdbUserId: string, page?: SourcePage) {
  console.log(`Fetching IMDb watchlist for user ${imdbUserId}...`);
  const { items, complete, nextPage } = await getImdbWatchlist(
    imdbUserId,
    page,
  );
  const metas = toMetas(
    items,
    `watchlist data received from IMDb for user ${imdbUserId}`,
  );
  const data: ImdbListData = {
    metas,
    complete,
    ...(nextPage ? { nextPage } : {}),
    addedAt: addedDates(items),
  };
  return data;
}

async function getChartEdges(entry: ChartEntry) {
  switch (entry.query.kind) {
    case "chartTitles": {
      const query = buildChartTitlesQuery(entry.query.chartType);
      const edges: ImdbEdge[] = [];
      let after: string | null = null;

      for (let page = 0; page < entry.maxPages; page++) {
        const json: GraphQLResponse = await queryImdbGraphQL(
          "ChartTitles",
          query,
          { first: entry.first, after },
        );

        if (json.errors?.length) {
          throw new Error("IMDb returned an incomplete chart response.");
        }

        const chart = json.data?.chartTitles;
        if (!chart) {
          throw new Error("IMDb returned an incomplete chart response.");
        }

        for (const edge of chart.edges ?? []) {
          edges.push({ listItem: edge.node });
        }

        const pageInfo = chart.pageInfo;
        if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
          break;
        }
        after = pageInfo.endCursor;
      }

      return edges;
    }

    case "boxOffice": {
      const json = await queryImdbGraphQL("BoxOffice", BOX_OFFICE_QUERY, {});

      if (json.errors?.length) {
        throw new Error("IMDb returned an incomplete chart response.");
      }

      const releases = json.data?.topGrossingReleases;
      if (!releases) {
        throw new Error("IMDb returned an incomplete chart response.");
      }

      const edges: ImdbEdge[] = [];
      for (const edge of releases.edges ?? []) {
        const title = edge.node.release?.titles?.[0];
        if (!title) {
          continue;
        }
        edges.push({ listItem: title });
      }

      return edges;
    }

    case "comingSoon": {
      const date = new Date().toISOString().slice(0, 10);
      const query = buildComingSoonQuery(entry.query.comingSoonType, date);
      const json = await queryImdbGraphQL("ComingSoon", query, {
        first: entry.first,
      });

      if (json.errors?.length) {
        throw new Error("IMDb returned an incomplete chart response.");
      }

      const comingSoon = json.data?.comingSoon;
      if (!comingSoon) {
        throw new Error("IMDb returned an incomplete chart response.");
      }

      return (comingSoon.edges ?? []).map((edge) => ({ listItem: edge.node }));
    }
  }
}

export async function fetchChart(sourceId: string) {
  const entry = CHART_BY_ID.get(sourceId);
  if (!entry) {
    throw new Error(ERROR_NOT_FOUND);
  }

  console.log(`Fetching IMDb chart ${sourceId}...`);
  const edges = await getChartEdges(entry);
  const metas = toMetas(edges, `chart data received from IMDb for ${sourceId}`);
  const data: ImdbListData = { metas, complete: true };
  return data;
}

export async function validateImdbList(
  listId: string,
  onTitleCount?: ProviderContext["onTitleCount"],
) {
  const json = await queryImdbGraphQL(
    "ValidateList",
    VALIDATE_LIST_QUERY(!!onTitleCount),
    {
      listId,
    },
  );
  const result = validationResult(`List ${listId}`, json, json.data?.list);
  const total = json.data?.list?.titleListItemSearch?.total;
  if (result.valid && total != null) onTitleCount?.(listId, total);
  return result;
}

export function getImdbList(listId: string, page?: SourcePage) {
  return readListPages(
    `List ${listId}`,
    { private: ERROR_LIST_PRIVATE, notFound: ERROR_LIST_NOT_FOUND },
    async (first, after) => {
      const json = await queryImdbGraphQL("ListPage", LIST_QUERY, {
        listId,
        first,
        after,
        ...(page?.reverse ? { sort: REVERSE_LIST_ORDER } : {}),
      });
      return { json, list: json.data?.list };
    },
    MAX_ITEMS,
    page,
  );
}

export async function fetchList(listId: string, page?: SourcePage) {
  console.log(`Fetching IMDb list ${listId}...`);
  const { items, complete, nextPage } = await getImdbList(listId, page);
  const metas = toMetas(items, `list data received from IMDb for ${listId}`);
  const data: ImdbListData = {
    metas,
    complete,
    ...(nextPage ? { nextPage } : {}),
    addedAt: addedDates(items),
  };
  return data;
}

/**
 * Whether a user's ratings are public. IMDb refuses the ratings of a missing
 * user as it refuses private ones, so the watchlist query tells them apart:
 * it answers null for a missing user.
 */
export async function validateImdbRatings(input: string) {
  let userId: string;
  try {
    userId = await normalizeImdbUserId(input);
  } catch (error) {
    if (classifyImdbError(error) === "not_found") {
      return { valid: false, reason: "not_found" } satisfies ValidationResult;
    }
    throw error;
  }

  const json = await queryImdbGraphQL(
    "ValidateRatings",
    VALIDATE_RATINGS_QUERY,
    { userId },
  );
  if (!json.errors?.length && json.data?.advancedTitleSearch) {
    return { valid: true, userId } satisfies ValidationResult;
  }
  if (!hasForbiddenError(json.errors)) {
    throw new Error(`IMDb could not check the ratings of ${userId}`);
  }
  const owner = await queryImdbGraphQL("ValidateWatchlist", VALIDATE_QUERY(), {
    urConst: userId,
  });
  if (owner.errors?.length && !hasForbiddenError(owner.errors)) {
    throw new Error(
      formatImdbGraphQLError(`Watchlist for ${userId}`, owner.errors),
    );
  }
  if (
    !hasForbiddenError(owner.errors) &&
    (!owner.data || owner.data.predefinedList === undefined)
  ) {
    throw new Error(
      `Watchlist for ${userId} returned an incomplete IMDb response (missing list data).`,
    );
  }
  const exists =
    !!owner.data?.predefinedList || hasForbiddenError(owner.errors);
  return {
    valid: false,
    reason: exists ? "private" : "not_found",
  } satisfies ValidationResult;
}

/** The newest MAX_RATINGS ratings of a user, newest first. */
export async function getImdbRatings(input: string) {
  const userId = await normalizeImdbUserId(input);
  return readListPages(
    `Ratings of ${userId}`,
    { private: ERROR_RATINGS_PRIVATE, notFound: ERROR_RATINGS_NOT_FOUND },
    async (first, after) => {
      const json = await queryImdbGraphQL("UserRatings", RATINGS_QUERY, {
        userId,
        first,
        after,
      });
      if (json.errors?.length && !hasForbiddenError(json.errors)) {
        throw new Error(`IMDb could not read the ratings of ${userId}`);
      }
      const search = json.data?.advancedTitleSearch;
      return {
        json,
        list: search && {
          titleListItemSearch: {
            total: search.total,
            pageInfo: search.pageInfo,
            edges: (search.edges ?? []).flatMap((edge) => {
              const title = edge.node?.title;
              return title
                ? [
                    {
                      node: { createdDate: title.userRating?.date },
                      listItem: title,
                    },
                  ]
                : [];
            }),
          },
        },
      };
    },
    MAX_RATINGS,
    undefined,
    false,
  );
}

/** A user's ratings, oldest first, each dated by its rating. */
export async function fetchRatings(userId: string) {
  console.log(`Fetching IMDb ratings of ${userId}...`);
  const { items, complete } = await getImdbRatings(userId);
  const oldestFirst = [...items].reverse();
  const metas = toMetas(
    oldestFirst,
    `ratings received from IMDb for ${userId}`,
  );
  const data: ImdbListData = {
    metas,
    complete,
    addedAt: addedDates(oldestFirst),
  };
  return data;
}

const TITLES_BY_ID_QUERY = `
  query TitlesById($ids: [ID!]!) {
    titles(ids: $ids) { ${TITLE_FRAGMENT} }
  }
`;

export const IMDB_TITLES_BATCH_SIZE = 250;
export const IMDB_BULK_TITLE_SLOTS = 5;
const withBulkTitleSlot = limitConcurrency(IMDB_BULK_TITLE_SLOTS);
export const IMDB_SHORT_TITLE_SLOTS = 8;
const withShortTitleSlot = limitConcurrency(IMDB_SHORT_TITLE_SLOTS);

async function fetchRawTitleBatch(ids: string[], signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const json = await queryImdbGraphQL(
    "TitlesById",
    TITLES_BY_ID_QUERY,
    { ids },
    signal,
  );
  const nodes = (json.data?.titles ?? []).filter(
    (node): node is TitleNode => !!node?.id && !!node.titleText,
  );
  return convertToStremioFormat(
    processWatchlist(nodes.map((listItem) => ({ listItem }))),
  );
}

export async function fetchTitleBatch(
  ids: string[],
  options: {
    bulk?: boolean;
    priority?: number | (() => number);
    signal?: AbortSignal;
  } = {},
) {
  if (ids.length === 0) return [];
  return options.bulk
    ? withBulkTitleSlot(
        () => fetchRawTitleBatch(ids, options.signal),
        options.priority ?? 0,
      )
    : withShortTitleSlot(() => fetchRawTitleBatch(ids, options.signal));
}

/**
 * Fetches the lightweight sorting index of a public IMDb `ls`/`ur` list in a
 * bounded sequence of pages, requesting only `id`,
 * `titleType`, and the specified sort/tie-break fields.
 *
 * Throws `SourceUnavailableError("private" | "not_found")` when IMDb reports a
 * private or missing list. Returns `null` on any truncation, unconfirmed
 * visibility, non-FORBIDDEN error, malformed response, or transport failure so
 * the caller falls back cleanly to the full paginated scraper.
 */
export async function fetchImdbListSortIndex(
  sourceRef: string,
  signal?: AbortSignal,
  fields: readonly ImdbSortIndexField[] = [
    "title",
    "year",
    "released",
    "rating",
    "runtime",
  ],
) {
  if (!/^(?:ls|ur)\d+$/u.test(sourceRef)) return null;
  if (signal?.aborted) return null;

  const isList = isListId(sourceRef);
  const operationName = isList ? "ListSortIndex" : "WatchListSortIndex";
  const query = buildSortIndexQuery(isList, fields);
  const target = isList ? { listId: sourceRef } : { urConst: sourceRef };
  const shape = lightTitleNodeSchema.pick({
    id: true,
    titleType: true,
    ...(fields.includes("title") && { titleText: true }),
    ...(fields.includes("year") && { releaseYear: true }),
    ...(fields.includes("released") && { releaseDate: true }),
    ...(fields.includes("rating") && { ratingsSummary: true }),
    ...(fields.includes("runtime") && { runtime: true }),
  });
  const page = z.array(z.object({ listItem: shape }));
  const metas: StremioMeta[] = [];
  const cursors = new Set<string>();
  let total: number | undefined;
  let received = 0;
  let after: string | undefined;
  while (!signal?.aborted) {
    const first = Math.min(
      SORT_INDEX_PAGE_SIZE,
      (total ?? IMDB_SORT_INDEX_LIMIT) - received,
    );
    const variables = { ...target, first, after };
    let body: unknown;
    try {
      body = await requestImdb(operationName, query, variables, signal);
    } catch {
      return null;
    }

    const parsed = lightGraphqlResponseSchema.safeParse(body);
    if (!parsed.success) return null;

    const json = parsed.data;
    const privateMessage = isList ? ERROR_LIST_PRIVATE : ERROR_PRIVATE;
    const notFoundMessage = isList ? ERROR_LIST_NOT_FOUND : ERROR_NOT_FOUND;

    const inspected = inspectPublicListPayload(
      json,
      isList ? json.data?.list : json.data?.predefinedList,
    );
    if (inspected.status === "private") {
      throw new SourceUnavailableError("private", privateMessage);
    }
    if (inspected.status === "not_found") {
      throw new SourceUnavailableError("not_found", notFoundMessage);
    }
    if (inspected.status !== "public") return null;

    const search = inspected.list.titleListItemSearch;

    if (
      !search ||
      search.total == null ||
      search.total > IMDB_SORT_INDEX_LIMIT ||
      (total !== undefined && total !== search.total) ||
      search.pageInfo?.hasNextPage == null ||
      !search.edges
    )
      return null;
    total = search.total;
    received += search.edges.length;
    if (received > total) return null;
    const parsedEdges = page.safeParse(search.edges);
    if (!parsedEdges.success) return null;
    metas.push(...convertToStremioFormat(processWatchlist(parsedEdges.data)));

    if (!search.pageInfo.hasNextPage) return received === total ? metas : null;
    after = search.pageInfo.endCursor ?? undefined;
    if (
      !after ||
      cursors.has(after) ||
      received === total ||
      search.edges.length !== first
    )
      return null;
    cursors.add(after);
  }
  return null;
}
