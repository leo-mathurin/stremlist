import { timeCatalogCall } from "../lib/catalog-timing";
import { limitConcurrency } from "../lib/concurrency";
import {
  currentReadPriority,
  currentReadQueue,
} from "../providers/read-priority";
import {
  FACEBOOK_EXTERNAL_HIT_USER_AGENT,
  IMDB_RATINGS_REF_PATTERN,
} from "@stremlist/shared/constants";
import { CHART_BY_ID, isChartId } from "@stremlist/shared/imdb-charts";
import type { ChartEntry } from "@stremlist/shared/imdb-charts";
import type { StremioMeta, CatalogData } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { HttpError, ProviderServerError } from "../providers/http";
import { ReversePageUnsupportedError } from "../providers/types";

const GRAPHQL_ENDPOINT = "https://api.graphql.imdb.com/";
const GRAPHQL_CLIENT_NAME = "imdb-next-desktop";

const PAGE_SIZE = 750;
export const FIRST_CATALOG_PAGE_SIZE = 400;

/** Read only one page of a list, from its start or from its end. */
export interface ImdbFirstPage {
  reverse: boolean;
  /** `FIRST_CATALOG_PAGE_SIZE` when absent. */
  size?: number;
}

const REVERSE_LIST_ORDER = { by: "LIST_ORDER", order: "DESC" };
const IMDB_CURSOR_WINDOW_SIZE = 10_000;
const MAX_ITEMS = 15_000;
const MAX_RATINGS = IMDB_CURSOR_WINDOW_SIZE;
const PAGES_AHEAD = 5;
const MIN_PAGE_AHEAD_SIZE = 250;

function pagesFor(maxItems: number) {
  return (
    Math.floor(maxItems / IMDB_CURSOR_WINDOW_SIZE) *
      Math.ceil(IMDB_CURSOR_WINDOW_SIZE / PAGE_SIZE) +
    Math.ceil((maxItems % IMDB_CURSOR_WINDOW_SIZE) / PAGE_SIZE)
  );
}

function getPageSize(itemsFetched: number, targetItems: number) {
  const remaining = targetItems - itemsFetched;
  const cursorWindowRemaining =
    IMDB_CURSOR_WINDOW_SIZE - (itemsFetched % IMDB_CURSOR_WINDOW_SIZE);
  return Math.min(PAGE_SIZE, remaining, cursorWindowRemaining);
}

const TITLE_FRAGMENT = `
  id
  titleText { text }
  titleType { text }
  releaseYear { year }
  releaseDate { year month day }
  ratingsSummary { aggregateRating }
  titleGenres { genres { genre { text } } }
  plot { plotText { plainText } }
  primaryImage { url }
  runtime { seconds }
  principalCredits {
    category { id }
    credits(limit: 5) {
      name { nameText { text } }
    }
  }
`;

const WATCHLIST_QUERY = `
  query WatchListPage($urConst: ID!, $first: Int!, $after: String, $position: Int, $sort: TitleListSearchSort) {
    predefinedList(classType: WATCH_LIST, userId: $urConst) {
      id
      visibility { id }
      titleListItemSearch(first: $first, after: $after, jumpToPosition: $position, sort: $sort) {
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
  query ListPage($listId: ID!, $first: Int!, $after: String, $position: Int, $sort: TitleListSearchSort) {
    list(id: $listId) {
      id
      name { originalText }
      visibility { id }
      listType { id }
      titleListItemSearch(first: $first, after: $after, jumpToPosition: $position, sort: $sort) {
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
  query UserRatings($userId: ID!, $first: Int!, $after: String, $position: Int) {
    advancedTitleSearch(
      first: $first
      after: $after
      jumpToPosition: $position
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

const VALIDATE_LIST_QUERY = `
  query ValidateList($listId: ID!) {
    list(id: $listId) {
      id
      visibility { id }
      listType { id }
    }
  }
`;

const textSchema = z.object({ text: z.string().nullish() }).nullish();

const titleNodeSchema = z.object({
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
  runtime: z.object({ seconds: z.number().nullish() }).nullish(),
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

const imdbEdgeSchema = z.object({
  node: z.object({ createdDate: z.string().nullish() }).nullish(),
  listItem: titleNodeSchema,
});
type ImdbEdge = z.infer<typeof imdbEdgeSchema>;

const pageInfoSchema = z.object({
  hasNextPage: z.boolean().nullish(),
  endCursor: z.string().nullish(),
});

const titleListItemSearchSchema = z.object({
  total: z.number().nullish(),
  pageInfo: pageInfoSchema.nullish(),
  edges: z.array(imdbEdgeSchema).nullish(),
});

const imdbListSchema = z.object({
  id: z.string().nullish(),
  name: z.object({ originalText: z.string().nullish() }).nullish(),
  visibility: z.object({ id: z.string().nullish() }).nullish(),
  listType: z.object({ id: z.string().nullish() }).nullish(),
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
  errors: z
    .array(
      z.object({
        message: z.string().nullish(),
        path: z.array(z.union([z.string(), z.number()])).nullish(),
        extensions: z.object({ code: z.string().nullish() }).nullish(),
      }),
    )
    .nullish(),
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

const ERROR_LIST_NOT_TITLES = "This IMDb list does not hold movies or series.";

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
  if (message === ERROR_LIST_NOT_TITLES) return "not_titles";
  return null;
}

function hasForbiddenError(errors: GraphQLResponse["errors"]) {
  return errors?.some((e) => e.extensions?.code === "FORBIDDEN") ?? false;
}

const SERVER_GRAPHQL_ERROR_CODES = new Set([
  "INTERNAL_SERVER_ERROR",
  "INTERNAL_ERROR",
  "SERVICE_UNAVAILABLE",
  "SERVICE_UNAVAILABLE_ERROR",
  "DOWNSTREAM_SERVICE_ERROR",
  "BAD_GATEWAY",
  "TIMEOUT",
  "GATEWAY_TIMEOUT",
  "UNAVAILABLE",
]);

const RATE_LIMIT_GRAPHQL_ERROR_CODES = new Set([
  "TOO_MANY_REQUESTS",
  "RATE_LIMITED",
  "THROTTLED",
]);

function isServerGraphQLError(errors: NonNullable<GraphQLResponse["errors"]>) {
  return (
    errors.length > 0 &&
    errors.every((e) => {
      const code = e.extensions?.code;
      return code != null && SERVER_GRAPHQL_ERROR_CODES.has(code);
    })
  );
}

function isTransientGraphQLError(errors: GraphQLResponse["errors"]) {
  return (
    errors?.some((e) => {
      const code = e.extensions?.code;
      return (
        code != null &&
        (SERVER_GRAPHQL_ERROR_CODES.has(code) ||
          RATE_LIMIT_GRAPHQL_ERROR_CODES.has(code))
      );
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

function imdbGraphQLError(
  label: string,
  errors: NonNullable<GraphQLResponse["errors"]>,
) {
  const message = formatImdbGraphQLError(label, errors);
  return isServerGraphQLError(errors)
    ? new ProviderServerError(message)
    : new Error(message);
}

type PublicListInspection<T> =
  | { status: "public"; list: T }
  | { status: "private" }
  | { status: "not_found" }
  | { status: "not_titles" }
  | { status: "graphql_error"; errors: NonNullable<GraphQLResponse["errors"]> }
  | { status: "incomplete"; detail: string };

function inspectPublicListPayload<
  T extends {
    visibility?: { id?: string | null } | null;
    listType?: { id?: string | null } | null;
  },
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
  if (list?.listType?.id && list.listType.id !== "TITLES") {
    return { status: "not_titles" } satisfies PublicListInspection<T>;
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
          ["id", "name", "visibility", "listType"].includes(String(path[1])),
      ) &&
      json.errors.some(({ path }) => path?.[1] === "id")
    ) {
      return { status: "not_found" } satisfies PublicListInspection<T>;
    }
    if (
      list === null &&
      json.errors.every(
        (error) =>
          error.extensions?.code === "BAD_USER_INPUT" &&
          /Value '(?:ur|ls)\d+' at '(?:requestingUserId|userId|listId)'/u.test(
            error.message ?? "",
          ),
      )
    ) {
      return { status: "not_found" } satisfies PublicListInspection<T>;
    }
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

async function queryImdbGraphQL(
  operationName: string,
  query: string,
  variables: Record<string, unknown>,
  signal = currentReadQueue().refreshSignal,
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

    if (!response.ok) {
      throw new HttpError(response.status, "", GRAPHQL_ENDPOINT);
    }

    return graphqlResponseSchema.parse(await response.json());
  });
}

type ValidationResult =
  | { valid: true; userId: string }
  | { valid: false; reason: "not_found" | "private" };

type ListValidationResult =
  | { valid: true }
  | { valid: false; reason: "not_found" | "private" | "not_titles" };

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

const VALIDATE_QUERY = `
  query ValidateWatchlist($urConst: ID!) {
    predefinedList(classType: WATCH_LIST, userId: $urConst) {
      id
      visibility { id }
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
    case "not_titles":
      return {
        valid: false,
        reason: "not_titles",
      } satisfies ListValidationResult;
    case "graphql_error":
      throw imdbGraphQLError(label, inspected.errors);
    case "incomplete":
      throw new Error(
        `${label} returned an incomplete IMDb response (${inspected.detail}).`,
      );
  }
}

export async function validateImdbWatchlist(input: string) {
  let userId: string;
  try {
    userId = await normalizeImdbUserId(input);
  } catch (error) {
    if (classifyImdbError(error) === "not_found") {
      return { valid: false, reason: "not_found" } satisfies ValidationResult;
    }
    throw error;
  }

  const json = await queryImdbGraphQL("ValidateWatchlist", VALIDATE_QUERY, {
    urConst: userId,
  });
  const result = validationResult(
    `Watchlist for ${userId}`,
    json,
    json.data?.predefinedList,
  );
  return result.valid
    ? ({ valid: true, userId } satisfies ValidationResult)
    : result;
}

interface ListPage {
  json: GraphQLResponse;
  list: ImdbList;
}

type ReadPage = (
  first: number,
  after: string | null,
  position?: number,
) => Promise<ListPage>;

function readPagesAhead(
  readPage: ReadPage,
  offset: number,
  target: number,
  total: number | null | undefined,
) {
  const run = limitConcurrency(PAGES_AHEAD);
  const pages = new Map<number, { first: number; read: Promise<ListPage> }>();
  const end = Math.min(target, IMDB_CURSOR_WINDOW_SIZE);
  const size = Math.min(
    PAGE_SIZE,
    Math.max(MIN_PAGE_AHEAD_SIZE, Math.ceil((end - offset) / PAGES_AHEAD)),
  );
  let failure: { error: unknown } | null = null;
  const stop = (error: unknown) => {
    failure ??= { error };
  };

  for (let start = offset; start < end; start += size) {
    const first = Math.min(size, end - start);
    const read = run(async () => {
      if (failure) throw failure.error;
      try {
        return await readPage(first, null, start + 1);
      } catch (error) {
        stop(error);
        throw error;
      }
    });
    read.catch(() => undefined);
    pages.set(start, { first, read });
  }

  return {
    readByCursor(first: number, after: string | null) {
      stop(new Error("The IMDb read goes on with its cursor."));
      return run(() => readPage(first, after));
    },
    async take(start: number, firstTitleId: string) {
      const page = pages.get(start);
      if (!page) return null;
      const result = await page.read;
      const search = result.list?.titleListItemSearch;
      const edges = search?.edges;
      const valid =
        !result.json.errors?.length &&
        search?.total === total &&
        edges?.length === page.first &&
        edges[0].listItem.id !== firstTitleId;
      return valid ? result : null;
    },
  };
}

function pageReader(readPage: ReadPage, readsAhead: boolean) {
  let ahead: ReturnType<typeof readPagesAhead> | null = null;
  let byPosition = readsAhead;
  return {
    startAhead(
      offset: number,
      target: number,
      total: number | null | undefined,
    ) {
      if (!byPosition || ahead) return;
      if (offset === PAGE_SIZE) {
        ahead = readPagesAhead(readPage, offset, target, total);
      } else {
        byPosition = false;
      }
    },
    async read(first: number, after: string | null, edges: ImdbEdge[]) {
      if (!ahead) return readPage(first, after);
      if (byPosition && edges.length > 0) {
        const page = await ahead.take(edges.length, edges[0].listItem.id);
        if (page) return page;
        byPosition = false;
      }
      return ahead.readByCursor(first, after);
    },
  };
}

async function readListPages(
  label: string,
  errors: { private: string; notFound: string },
  readPage: ReadPage,
  maxItems = MAX_ITEMS,
  requirePublicVisibility = true,
  firstPage?: ImdbFirstPage,
) {
  const edges: ImdbEdge[] = [];
  let after: string | null = null;
  let targetItems = maxItems;
  let complete = true;
  let hasMore = false;
  const truncate = () => {
    complete = false;
    console.warn(
      `${label} exceeded the ${maxItems.toLocaleString("en-US")}-item limit; remaining items truncated.`,
    );
  };

  const pages = pageReader(
    readPage,
    !firstPage && currentReadPriority() === "interactive",
  );

  const maxPages = firstPage ? 1 : pagesFor(maxItems);
  for (let page = 0; page < maxPages; page++) {
    const first = firstPage
      ? (firstPage.size ?? FIRST_CATALOG_PAGE_SIZE)
      : getPageSize(edges.length, targetItems);
    if (first <= 0) break;

    const { json, list } = await pages.read(first, after, edges);
    let resolvedList: NonNullable<ImdbList>;
    if (requirePublicVisibility) {
      const inspected = inspectPublicListPayload(json, list);
      switch (inspected.status) {
        case "private":
          throw new Error(errors.private);
        case "not_found":
          throw new Error(errors.notFound);
        case "not_titles":
          throw new Error(ERROR_LIST_NOT_TITLES);
        case "graphql_error":
          if (
            firstPage?.reverse &&
            !isTransientGraphQLError(inspected.errors)
          ) {
            throw new ReversePageUnsupportedError();
          }
          throw imdbGraphQLError(label, inspected.errors);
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
        throw imdbGraphQLError(label, json.errors);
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
    const pageInfo = search.pageInfo;
    if (
      firstPage?.reverse &&
      (search.total == null ||
        search.total > maxItems ||
        (pageInfo?.hasNextPage
          ? !pageInfo.endCursor || !search.edges.length
          : search.edges.length < search.total))
    ) {
      throw new ReversePageUnsupportedError();
    }
    targetItems = Math.min(search.total ?? maxItems, maxItems);
    const pageCapacity = Math.max(targetItems - edges.length, 0);
    edges.push(...search.edges.slice(0, pageCapacity));

    if (edges.length >= targetItems) {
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
    if (firstPage && pageInfo?.hasNextPage) {
      complete = false;
      hasMore = true;
      break;
    }
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
    pages.startAhead(edges.length, targetItems, search.total);

    if (page === maxPages - 1) truncate();
  }

  const items = firstPage?.reverse ? [...edges].reverse() : edges;
  return { items, complete, hasMore };
}

export async function getImdbWatchlist(
  input: string,
  firstPage?: ImdbFirstPage,
) {
  const userId = await normalizeImdbUserId(input);
  return readListPages(
    `Watchlist for ${userId}`,
    { private: ERROR_PRIVATE, notFound: ERROR_NOT_FOUND },
    async (first, after, position) => {
      const json = await queryImdbGraphQL("WatchListPage", WATCHLIST_QUERY, {
        urConst: userId,
        first,
        after,
        position,
        ...(firstPage?.reverse ? { sort: REVERSE_LIST_ORDER } : {}),
      });
      return { json, list: json.data?.predefinedList };
    },
    MAX_ITEMS,
    true,
    firstPage,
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
  complete: boolean;
  hasMore?: boolean;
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

export async function fetchWatchlist(
  imdbUserId: string,
  firstPage?: ImdbFirstPage,
) {
  console.log(`Fetching IMDb watchlist for user ${imdbUserId}...`);
  const { items, complete, hasMore } = await getImdbWatchlist(
    imdbUserId,
    firstPage,
  );
  const metas = toMetas(
    items,
    `watchlist data received from IMDb for user ${imdbUserId}`,
  );
  const data: ImdbListData = {
    metas,
    complete,
    ...(hasMore ? { hasMore: true } : {}),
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
          throw imdbGraphQLError(`Chart ${entry.id}`, json.errors);
        }

        const chart = json.data?.chartTitles;
        if (!chart) {
          throw new Error(
            `Chart ${entry.id} returned an incomplete IMDb response (missing chartTitles).`,
          );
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
        throw imdbGraphQLError(`Chart ${entry.id}`, json.errors);
      }

      const releases = json.data?.topGrossingReleases;
      if (!releases) {
        throw new Error(
          `Chart ${entry.id} returned an incomplete IMDb response (missing topGrossingReleases).`,
        );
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
        throw imdbGraphQLError(`Chart ${entry.id}`, json.errors);
      }

      const comingSoon = json.data?.comingSoon;
      if (!comingSoon) {
        throw new Error(
          `Chart ${entry.id} returned an incomplete IMDb response (missing comingSoon).`,
        );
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

export async function validateImdbList(listId: string) {
  const json = await queryImdbGraphQL("ValidateList", VALIDATE_LIST_QUERY, {
    listId,
  });
  return validationResult(`List ${listId}`, json, json.data?.list);
}

export function getImdbList(listId: string, firstPage?: ImdbFirstPage) {
  return readListPages(
    `List ${listId}`,
    { private: ERROR_LIST_PRIVATE, notFound: ERROR_LIST_NOT_FOUND },
    async (first, after, position) => {
      const json = await queryImdbGraphQL("ListPage", LIST_QUERY, {
        listId,
        first,
        after,
        position,
        ...(firstPage?.reverse ? { sort: REVERSE_LIST_ORDER } : {}),
      });
      return { json, list: json.data?.list };
    },
    MAX_ITEMS,
    true,
    firstPage,
  );
}

export async function fetchList(listId: string, firstPage?: ImdbFirstPage) {
  console.log(`Fetching IMDb list ${listId}...`);
  const { items, complete, hasMore } = await getImdbList(listId, firstPage);
  const metas = toMetas(items, `list data received from IMDb for ${listId}`);
  const data: ImdbListData = {
    metas,
    complete,
    ...(hasMore ? { hasMore: true } : {}),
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
    if (json.errors?.length) {
      throw imdbGraphQLError(`Ratings of ${userId}`, json.errors);
    }
    throw new Error(
      `Ratings of ${userId} returned an incomplete IMDb response (missing advancedTitleSearch).`,
    );
  }
  const owner = await queryImdbGraphQL("ValidateWatchlist", VALIDATE_QUERY, {
    urConst: userId,
  });
  if (owner.errors?.length && !hasForbiddenError(owner.errors)) {
    throw imdbGraphQLError(`Watchlist for ${userId}`, owner.errors);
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
    async (first, after, position) => {
      const json = await queryImdbGraphQL("UserRatings", RATINGS_QUERY, {
        userId,
        first,
        after,
        position,
      });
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

const TITLES_BATCH_SIZE = 250;

/**
 * Full Stremio metadata for IMDb IDs, in batches. Used by the shared
 * enrichment step for Providers that only give IMDb IDs. Unknown IDs and
 * non-video titles (episodes, games…) are left out of the result.
 */
export async function fetchTitlesByIds(
  imdbIds: string[],
  signal?: AbortSignal,
) {
  const result = new Map<string, StremioMeta>();
  for (let start = 0; start < imdbIds.length; start += TITLES_BATCH_SIZE) {
    const ids = imdbIds.slice(start, start + TITLES_BATCH_SIZE);
    const json = await queryImdbGraphQL(
      "TitlesById",
      TITLES_BY_ID_QUERY,
      { ids },
      signal,
    );
    const nodes = (json.data?.titles ?? []).filter(
      (node): node is TitleNode => !!node?.id && !!node.titleText,
    );
    const metas = convertToStremioFormat(
      processWatchlist(nodes.map((listItem) => ({ listItem }))),
    );
    for (const meta of metas) result.set(meta.id, meta);
  }
  return result;
}
