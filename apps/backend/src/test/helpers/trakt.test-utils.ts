import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import { vi } from "vite-plus/test";
import type { FakeRequest } from "./msw.test-utils";
import {
  readFakeRequest,
  statusAnswer,
  unexpectedRequest,
} from "./msw.test-utils";

export const TRAKT_API = "https://api.trakt.tv";

/** Trakt list items for these Titles, as the Trakt list endpoints send them. */
export function traktItems(metas: StremioMeta[]) {
  return metas.map((meta) => {
    const media = { title: meta.name, ids: { imdb: meta.id } };
    return meta.type === "series"
      ? { type: "show", show: media }
      : { type: "movie", movie: media };
  });
}

const VISITOR_CAPPED_PATH =
  /^\/users\/[^/]+\/(watchlist|favorites|ratings|history|watched|collection)(\/|$)/;

/** Configures a Trakt app, so that the Trakt adapter sends its requests. */
export function useTraktApp() {
  vi.stubEnv("TRAKT_CLIENT_ID", "trakt-app");
  vi.stubEnv("TRAKT_CLIENT_SECRET", "");
}

type TraktAnswer = unknown[] | { status: number; body?: unknown };

/**
 * A Trakt API in memory. It serves the items that a test stores for a path,
 * page by page as Trakt does, and keeps every request it receives. A path
 * answers GET only, unless the test gives the method of a write, for example
 * `reply(path, body, 201, "POST")`. A request with another method or for
 * another path is an `unexpectedRequest` that fails the test: a test that
 * wants an error answer sets it with `fail` or `failOthers`.
 */
export class FakeTrakt {
  /** The GET answers by path. */
  readonly paths = new Map<string, TraktAnswer>();
  /** The answers of other methods by `${method} ${path}`, for example `POST /sync/watchlist`. */
  readonly writes = new Map<string, { status: number; body?: unknown }>();
  readonly requests: FakeRequest[] = [];
  private othersStatus: number | null = null;
  /**
   * Trakt's visitor depth (25 since 2026-12-10): a request without a token
   * to a user's watchlist, favorites, ratings, history, watched or
   * collection gets only this many items, whatever its page and limit.
   */
  visitorDepth: number | null = null;

  /** The MSW handler of every Trakt API call. */
  readonly handler = http.all(`${TRAKT_API}/*`, ({ request }) =>
    this.answer(request),
  );

  reset() {
    this.paths.clear();
    this.writes.clear();
    this.requests.length = 0;
    this.othersStatus = null;
    this.visitorDepth = null;
  }

  /** Serves these Titles as the items of `path`, for example `/users/leo/watchlist`. */
  serve(path: string, metas: StremioMeta[]) {
    this.paths.set(path, traktItems(metas));
  }

  /**
   * Serves these raw Trakt items as `path`, for items that `serve` cannot
   * make: no IMDb ID, dates, ratings.
   */
  serveItems(path: string, items: unknown[]) {
    this.paths.set(path, structuredClone(items));
  }

  /**
   * Answers `method` requests to `path` with this JSON body (not paged), for
   * example `reply("/sync/watchlist", result, 201, "POST")` for a sync result.
   */
  reply(path: string, body: unknown, status = 200, method = "GET") {
    this.set(method, path, { status, body });
  }

  /** Answers `method` requests to `path` with this status, and optionally this JSON body. */
  fail(path: string, status: number, body?: unknown, method = "GET") {
    this.set(method, path, { status, body });
  }

  private set(
    method: string,
    path: string,
    answer: { status: number; body?: unknown },
  ) {
    if (method === "GET") this.paths.set(path, answer);
    else this.writes.set(`${method} ${path}`, answer);
  }

  /**
   * Answers every GET of a path that has no answer of its own with this
   * status, for a test that reads every Trakt list on purpose.
   */
  failOthers(status: number) {
    this.othersStatus = status;
  }

  /** The requests to `path`. */
  requestsOf(path: string) {
    return this.requests.filter((request) => request.path === path);
  }

  async answer(request: Request) {
    const received = await readFakeRequest(request);
    this.requests.push(received);
    const answer =
      request.method === "GET"
        ? this.paths.get(received.path)
        : this.writes.get(`${request.method} ${received.path}`);
    if (answer === undefined) {
      return this.othersStatus === null || request.method !== "GET"
        ? unexpectedRequest(
            request,
            `FakeTrakt serves no ${request.method} answer here`,
          )
        : new HttpResponse(null, { status: this.othersStatus });
    }
    if (!Array.isArray(answer)) {
      return statusAnswer(answer);
    }
    if (
      this.visitorDepth !== null &&
      received.token === null &&
      VISITOR_CAPPED_PATH.test(received.path)
    ) {
      const depth = this.visitorDepth;
      const page = Number(received.query.get("page") ?? 1);
      return HttpResponse.json(page === 1 ? answer.slice(0, depth) : [], {
        headers: {
          "X-Pagination-Page": String(page),
          "X-Pagination-Page-Count": "1",
          "X-Pagination-Item-Count": String(Math.min(depth, answer.length)),
          "X-Visitor-Depth": String(depth),
        },
      });
    }
    const limit = Number(received.query.get("limit") ?? answer.length);
    const page = Number(received.query.get("page") ?? 1);
    const pageCount = Math.max(1, Math.ceil(answer.length / limit));
    return HttpResponse.json(answer.slice((page - 1) * limit, page * limit), {
      headers: {
        "X-Pagination-Page": String(page),
        "X-Pagination-Page-Count": String(pageCount),
        "X-Pagination-Item-Count": String(answer.length),
      },
    });
  }
}
