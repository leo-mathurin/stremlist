import { http, HttpResponse } from "msw";
import { vi } from "vite-plus/test";
import { z } from "zod";
import { unexpectedRequest } from "./msw.test-utils";

export const BINGERS_API = "https://api.bingers.app/v1";

const scrobbleBody = z.object({
  items: z.array(z.object({ title: z.string() })),
});
const actionsBody = z.object({
  actions: z.array(z.object({ action: z.string(), title: z.string() })),
});

/** Configures the Bingers client, so that the Bingers adapter can connect. */
export function useBingersApp() {
  vi.stubEnv(
    "BINGERS_CLIENT_ID",
    "https://api.stremlist.test/oauth/bingers/client.json",
  );
}

/** One Title of the fake catalog. */
export interface FakeTitle {
  id: string;
  kind: "movie" | "show";
  title: string;
  year: number;
  imdb?: string;
  tmdb?: string;
}

/** One followed Title of the fake library, as LibraryTitle gives it. */
export interface FakeFollow {
  id: string;
  status: string;
  favorite?: true;
  hidden?: true;
  followed_at: string;
  last_watched_at?: string | null;
  furthest?: { season: number; number: number } | null;
}

/** One request that the fake Bingers API received. */
export interface BingersRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  token: string | null;
  body: unknown;
}

interface RateLimit {
  perMinute: number;
  perHour: number;
}

/** A Bingers ID: a UUID made from a number, to keep fixtures readable. */
export function bingersId(n: number) {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function summary(title: FakeTitle) {
  return {
    id: title.id,
    kind: title.kind,
    title: title.title,
    year: title.year,
    ids: {
      ...(title.imdb ? { imdb: title.imdb } : {}),
      ...(title.tmdb ? { tmdb: title.tmdb } : {}),
    },
    poster: null,
  };
}

/**
 * The Bingers API in memory, with the shapes of its OpenAPI contract: a
 * catalog, the library of one user, custom lists, favorites and charts. It
 * keeps every request, applies follow, unfollow, watch and unwatch, and can
 * enforce the per-user rate limit (60 a minute, 1,000 an hour) with 429
 * answers. `fail` makes one path answer an error. Bingers refuses a whole
 * request when an untyped IMDb ref matches both a show and a movie; the fake
 * refuses every untyped IMDb ref.
 */
export class FakeBingers {
  readonly titles = new Map<string, FakeTitle>();
  library: FakeFollow[] = [];
  readonly lists = new Map<string, { name: string; items: string[] }>();
  favorites: string[] = [];
  readonly charts = new Map<string, string[]>();
  readonly scrobbles: unknown[] = [];
  readonly actions: unknown[] = [];
  readonly requests: BingersRequest[] = [];
  readonly failures = new Map<string, { status: number; body?: unknown }>();
  handle: string | null = "leo";
  rateLimit: RateLimit | null = null;
  /** 429 answers sent because of `rateLimit`. */
  throttled = 0;
  private readonly sent = new Map<string, number[]>();
  /** Requests in flight now, and the most at once. */
  inFlight = 0;
  maxInFlight = 0;

  readonly handler = http.all(`${BINGERS_API}/*`, ({ request }) =>
    this.answer(request),
  );

  reset() {
    this.titles.clear();
    this.library = [];
    this.lists.clear();
    this.favorites = [];
    this.charts.clear();
    this.scrobbles.length = 0;
    this.actions.length = 0;
    this.requests.length = 0;
    this.failures.clear();
    this.handle = "leo";
    this.rateLimit = null;
    this.throttled = 0;
    this.sent.clear();
    this.inFlight = 0;
    this.maxInFlight = 0;
  }

  addTitle(title: FakeTitle) {
    this.titles.set(title.id, title);
    return title;
  }

  follow(title: FakeTitle, follow: Omit<FakeFollow, "id">) {
    this.addTitle(title);
    this.library.push({ id: title.id, ...follow });
  }

  /** Answers `method` requests to `path` with this status and body. */
  fail(path: string, status: number, body?: unknown, method = "GET") {
    this.failures.set(`${method} ${path}`, { status, body });
  }

  requestsOf(path: string, method = "GET") {
    return this.requests.filter(
      (request) => request.path === path && request.method === method,
    );
  }

  private row(follow: FakeFollow) {
    const title = this.titles.get(follow.id);
    if (!title) throw new Error(`No fake title ${follow.id}`);
    return {
      id: title.id,
      kind: title.kind,
      title: title.title,
      year: title.year,
      genres: [],
      status: follow.status,
      ...(follow.favorite ? { favorite: true } : {}),
      ...(follow.hidden ? { hidden: true } : {}),
      followed_at: follow.followed_at,
      last_watched_at: follow.last_watched_at ?? null,
      progress:
        title.kind === "show"
          ? { furthest: follow.furthest ?? null, next: null }
          : null,
    };
  }

  private byImdb(ref: string) {
    const match = /^imdb:(?:(movie|show):)?(tt\d+)$/.exec(ref);
    if (!match) return undefined;
    const [, kind, imdb] = match;
    return [...this.titles.values()].find(
      (title) => title.imdb === imdb && (!kind || title.kind === kind),
    );
  }

  private untyped(refs: string[]) {
    const ref = refs.find((candidate) => candidate.startsWith("imdb:tt"));
    if (!ref) return null;
    return HttpResponse.json(
      {
        error: {
          code: "bad_request",
          message: `'${ref}' matches both a show and a movie`,
        },
      },
      { status: 400 },
    );
  }

  private limited(token: string) {
    if (!this.rateLimit) return null;
    const now = Date.now();
    const sent = this.sent.get(token) ?? [];
    this.sent.set(token, sent);
    const minute = sent.filter((at) => now - at < 60_000).length;
    const hour = sent.filter((at) => now - at < 3_600_000).length;
    if (minute >= this.rateLimit.perMinute || hour >= this.rateLimit.perHour) {
      this.throttled += 1;
      return HttpResponse.json(
        { error: { code: "rate_limited", message: "Too many requests" } },
        { status: 429, headers: { "Retry-After": "30" } },
      );
    }
    sent.push(now);
    return null;
  }

  async answer(request: Request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/v1/, "");
    const raw = request.method === "GET" ? "" : await request.text();
    const body: unknown = raw ? JSON.parse(raw) : null;
    this.requests.push({
      method: request.method,
      path,
      query: url.searchParams,
      token:
        request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
      body,
    });
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const throttled = this.limited(
        request.headers.get("Authorization") ?? "",
      );
      if (throttled) return throttled;
      const failure = this.failures.get(`${request.method} ${path}`);
      if (failure) {
        return failure.body === undefined
          ? new HttpResponse(null, { status: failure.status })
          : HttpResponse.json(failure.body, { status: failure.status });
      }
      return this.route(request, path, url.searchParams, body);
    } finally {
      this.inFlight -= 1;
    }
  }

  private route(
    request: Request,
    path: string,
    query: URLSearchParams,
    body: unknown,
  ) {
    const limit = Number(query.get("limit") ?? 25);
    const offset = Number(query.get("cursor") ?? 0);
    const page = <T>(items: T[]) => ({
      items: items.slice(offset, offset + limit),
      next_cursor:
        offset + limit < items.length ? String(offset + limit) : null,
    });
    if (request.method === "GET") {
      if (path === "/me") {
        return HttpResponse.json({
          id: "user-1",
          handle: this.handle,
          scopes: ["library:read", "library:write", "profile"],
        });
      }
      if (path === "/library") {
        return HttpResponse.json(page(this.library.map((f) => this.row(f))));
      }
      if (path === "/titles") {
        const ids = (query.get("ids") ?? "").split(",").filter(Boolean);
        if (ids.length > 100) {
          return HttpResponse.json(
            { error: { code: "bad_request", message: "Max 100 ids" } },
            { status: 400 },
          );
        }
        return HttpResponse.json({
          items: ids.flatMap((id) => {
            const title = this.titles.get(id);
            return title ? [summary(title)] : [];
          }),
        });
      }
      if (path === "/favorites") {
        return HttpResponse.json({
          items: this.favorites.slice(0, limit).flatMap((id) => {
            const follow = this.library.find((f) => f.id === id);
            return follow ? [this.row(follow)] : [];
          }),
        });
      }
      if (path === "/lists") {
        return HttpResponse.json({
          items: [...this.lists].map(([id, list]) => ({
            id,
            name: list.name,
            private: true,
            count: list.items.length,
          })),
        });
      }
      const list = /^\/lists\/([^/]+)$/.exec(path);
      if (list) {
        const found = this.lists.get(list[1]);
        if (!found) {
          return HttpResponse.json(
            { error: { code: "not_found", message: "Unknown list" } },
            { status: 404 },
          );
        }
        const items = found.items.flatMap((id, position) => {
          const title = this.titles.get(id);
          return title
            ? [
                {
                  ...summary(title),
                  position: position + 1,
                  added_at: new Date(
                    Date.UTC(2026, 0, 1 + position),
                  ).toISOString(),
                },
              ]
            : [];
        });
        return HttpResponse.json({
          list: { id: list[1], name: found.name, private: true },
          ...page(items),
        });
      }
      if (path === "/trending") {
        const ids =
          this.charts.get(`${query.get("list")}/${query.get("kind")}`) ?? [];
        return HttpResponse.json({
          items: ids.slice(0, limit).flatMap((id) => {
            const title = this.titles.get(id);
            return title ? [summary(title)] : [];
          }),
        });
      }
      if (path === "/library/check") {
        const refs = (query.get("titles") ?? "").split(",");
        const refused = this.untyped(refs);
        if (refused) return refused;
        return HttpResponse.json({
          items: refs.map((ref) => {
            const title = this.byImdb(ref);
            if (!title) return { ref, status: "unknown" };
            const follow = this.library.find((f) => f.id === title.id);
            return {
              ref,
              status: follow?.status ?? "not_in_library",
              last_watched_at: follow?.last_watched_at ?? null,
              furthest: follow?.furthest ?? null,
            };
          }),
        });
      }
    }
    if (request.method === "POST" && path === "/scrobble") {
      const { items } = scrobbleBody.parse(body);
      const refused = this.untyped(items.map((item) => item.title));
      if (refused) return refused;
      this.scrobbles.push(body);
      return HttpResponse.json({
        results: items.map((item, index) => ({
          index,
          action: "watch",
          status: this.byImdb(item.title) ? "ok" : "unresolved",
        })),
      });
    }
    if (request.method === "POST" && path === "/library/actions") {
      const { actions } = actionsBody.parse(body);
      const refused = this.untyped(actions.map((action) => action.title));
      if (refused) return refused;
      this.actions.push(body);
      return HttpResponse.json({
        results: actions.map((action, index) => {
          const title = this.byImdb(action.title);
          if (!title)
            return { index, action: action.action, status: "unresolved" };
          if (action.action === "follow") {
            this.library.push({
              id: title.id,
              status: title.kind === "movie" ? "to_watch" : "not_started",
              followed_at: new Date().toISOString(),
            });
          }
          if (action.action === "unfollow") {
            this.library = this.library.filter((f) => f.id !== title.id);
          }
          return { index, action: action.action, status: "ok" };
        }),
      });
    }
    return unexpectedRequest(
      request,
      `FakeBingers serves no ${request.method} answer here`,
    );
  }
}
