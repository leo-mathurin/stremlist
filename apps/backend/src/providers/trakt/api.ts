import { z } from "zod";
import {
  BurstLimiter,
  ensureOk,
  limitersPerUser,
  providerFetch,
  RateLimiter,
  sourceErrorFromHttp,
} from "../http";
import { oauthClient } from "../oauth-app";
import type { ConnectionAccess } from "../types";
import { ConnectionExpiredError, SourceUnavailableError } from "../types";

export const TRAKT_API = "https://api.trakt.tv";
export const TRAKT_AUTH = "https://auth.trakt.tv";

const TRAKT_PAGE_SIZE = 250;
const MAX_UNCOUNTED_PAGES = 40;
const PAGES_AT_ONCE = 4;

const publicReadLimiter = new BurstLimiter(150, 1);
const USER_WINDOW_MS = 5 * 60_000;
const USER_READS_PER_WINDOW = 450;
const limitersFor = limitersPerUser(() => ({
  read: new RateLimiter(USER_READS_PER_WINDOW, USER_WINDOW_MS),
  write: new RateLimiter(1, 1000),
}));

export const traktClient = oauthClient("TRAKT");

/** The string, or null when it is missing or empty. */
export function nonEmpty(value: string | null | undefined) {
  if (!value) return null;
  return value;
}

/** Headers of every Trakt API call; the token goes in `bearer`. */
export function traktHeaders() {
  const clientId = traktClient.clientId();
  if (!clientId) {
    throw new SourceUnavailableError("disabled", "Trakt is not configured");
  }
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "trakt-api-key": clientId,
    "trakt-api-version": "2",
  };
}

export interface TraktReadOptions {
  /**
   * For Source lists that anyone may read (a user's public watchlist): when
   * the Connection's token is refused, try once without it, so a 401 tells
   * "private" apart from "the Connection is broken".
   */
  publicFallback?: boolean;
  /** Query parameters added to the path's own. */
  query?: Record<string, string>;
}

async function send(
  path: string,
  query: Record<string, string> | undefined,
  auth?: { token: string; connection: ConnectionAccess },
) {
  return providerFetch(`${TRAKT_API}${path}`, {
    headers: traktHeaders(),
    bearer: auth?.token,
    query,
    limiter: auth ? limitersFor(auth.connection).read : publicReadLimiter,
  });
}

async function traktGet(
  path: string,
  connection: ConnectionAccess | null,
  options: TraktReadOptions = {},
) {
  const token = connection
    ? await connection.getAccessToken().catch((error: unknown) => {
        if (options.publicFallback && error instanceof ConnectionExpiredError) {
          return null;
        }
        throw error;
      })
    : null;
  if (!connection || token === null) {
    const response = await send(path, options.query);
    if (response.status === 401) {
      throw new SourceUnavailableError("private", `Trakt ${path} is private`);
    }
    return ensureOk(response, `${TRAKT_API}${path}`);
  }

  let response = await send(path, options.query, { token, connection });
  if (response.status === 401) {
    const renewed = await connection.getAccessToken();
    if (renewed !== token) {
      response = await send(path, options.query, {
        token: renewed,
        connection,
      });
    }
  }
  if (response.status === 401 && options.publicFallback) {
    response = await send(path, options.query);
    if (response.status === 401) {
      throw new SourceUnavailableError("private", `Trakt ${path} is private`);
    }
    await connection.reportRefused();
  }
  if (response.status === 401) {
    throw new SourceUnavailableError(
      "needs_connection",
      "Trakt refused the Connection's token",
    );
  }
  return ensureOk(response, `${TRAKT_API}${path}`);
}

/** GET and parse JSON. A 204 (Trakt's answer for some missing records) is null. */
export async function traktGetJson(
  path: string,
  connection: ConnectionAccess | null,
  options: TraktReadOptions = {},
) {
  const response = await traktGet(path, connection, options);
  if (response.status === 204) return null;
  return parseJsonText(await response.text());
}

/** traktGetJson() parsed with `schema`. */
export async function traktGetParsed<T>(
  path: string,
  schema: z.ZodType<T>,
  connection: ConnectionAccess | null,
  options: TraktReadOptions = {},
) {
  return schema.nullable().parse(await traktGetJson(path, connection, options));
}

function parseJsonText(text: string) {
  const parsed: unknown = text ? JSON.parse(text) : null;
  return parsed;
}

interface PaginateOptions<T> extends TraktReadOptions {
  maxItems: number;
  /**
   * For endpoints whose pagination headers are placeholders: ignore the page
   * count and read until an empty page, up to `MAX_UNCOUNTED_PAGES`.
   * https://developer.trakt.tv/docs/pagination#placeholder-counts
   */
  placeholderCounts?: boolean;
  /** Called with the first page when more pages follow, all within `maxItems`. */
  onFirstPage?: (items: T[]) => void;
}

function cutAtVisitorDepth(response: Response, pageItems: number) {
  const depth = Number(response.headers.get("X-Visitor-Depth"));
  return depth > 0 && pageItems >= depth;
}

/**
 * Every page of a paginated endpoint, up to `maxItems`, and whether
 * `maxItems` left items out. Pagination must be explicit: without `limit`
 * many endpoints return only their first 10 items. Endpoints where
 * pagination is optional answer without the page headers; their single
 * response is then the whole set. `visitorCapped` is true when Trakt gave
 * only its first items because the read had no token (`X-Visitor-Depth`,
 * since 2026-12-10, on a user's watchlist, favorites, ratings, history,
 * watched and collection): the pagination headers then describe the cut
 * answer, the read is not complete, and a read with a token gives the whole
 * set. With `placeholderCounts`, only an empty page proves that the read is
 * complete, so pages are read one by one. Otherwise the first page tells how
 * many there are, and the others are read a few at a time, each with its body
 * at once: the timeout of a request also covers its body.
 */
export async function traktGetAll<T>(
  path: string,
  schema: z.ZodType<T>,
  connection: ConnectionAccess | null,
  options: PaginateOptions<T>,
) {
  const readPage = async (page: number) => {
    const response = await traktGet(path, connection, {
      ...options,
      query: {
        ...options.query,
        page: String(page),
        limit: String(TRAKT_PAGE_SIZE),
      },
    });
    const data: unknown =
      response.status === 204 ? null : await response.json();
    return { response, data };
  };
  const items: T[] = [];
  let ahead: Awaited<ReturnType<typeof readPage>>[] = [];
  for (let page = 1; ; page++) {
    const { response, data } = ahead.shift() ?? (await readPage(page));
    if (!Array.isArray(data) || data.length === 0) break;
    items.push(...z.array(schema).parse(data));
    if (cutAtVisitorDepth(response, data.length)) {
      return {
        items: items.slice(0, options.maxItems),
        complete: false,
        visitorCapped: true,
      };
    }
    const pageCount = Number(response.headers.get("X-Pagination-Page-Count"));
    const lastPage =
      !options.placeholderCounts &&
      (!Number.isFinite(pageCount) || page >= pageCount);
    if (items.length >= options.maxItems) {
      return {
        items: items.slice(0, options.maxItems),
        complete: lastPage && items.length === options.maxItems,
        visitorCapped: false,
      };
    }
    if (lastPage) break;
    if (page === 1 && pageCount * TRAKT_PAGE_SIZE <= options.maxItems)
      options.onFirstPage?.(items);
    if (options.placeholderCounts && page >= MAX_UNCOUNTED_PAGES) {
      return { items, complete: false, visitorCapped: false };
    }
    if (!options.placeholderCounts && ahead.length === 0) {
      const wanted = Math.min(
        PAGES_AT_ONCE,
        pageCount - page,
        Math.ceil((options.maxItems - items.length) / TRAKT_PAGE_SIZE),
      );
      ahead = await Promise.all(
        Array.from({ length: wanted }, (_, index) =>
          readPage(page + 1 + index),
        ),
      );
    }
  }
  return { items, complete: true, visitorCapped: false };
}

/** Map an HttpError from Trakt to the Source list state it means. */
export function toSourceError(error: unknown) {
  return sourceErrorFromHttp(error, {
    404: "not_found",
    420: "premium_only",
    426: "premium_only",
  });
}

/**
 * POST a change through the Connection (1 write per second per user). Throws HttpError
 * on non-2xx (420: account limit reached, 426: Trakt VIP only).
 */
export async function traktPost(
  path: string,
  connection: ConnectionAccess,
  body: unknown,
) {
  const token = await connection.getAccessToken();
  const url = `${TRAKT_API}${path}`;
  const response = await ensureOk(
    await providerFetch(url, {
      method: "POST",
      headers: traktHeaders(),
      bearer: token,
      json: body,
      limiter: limitersFor(connection).write,
    }),
    url,
  );
  return parseJsonText(await response.text());
}
