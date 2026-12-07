import { http, HttpResponse } from "msw";
import { z } from "zod";

const translationsGetBody = z.object({
  language: z.string(),
  ids: z.array(z.string()),
});

const translationsPutBody = z.object({
  language: z.string(),
  rows: z.array(
    z.object({
      imdb_id: z.string(),
      title: z.string().nullable(),
      description: z.string().nullable(),
      checked_at: z.string(),
    }),
  ),
});

const postersGetBody = z.object({
  source: z.enum(["tmdb", "tvdb"]),
  ids: z.array(z.string()),
});

const postersPutBody = z.object({
  source: z.enum(["tmdb", "tvdb"]),
  rows: z.array(
    z.object({
      imdb_id: z.string(),
      poster: z.string().nullable(),
      checked_at: z.string(),
    }),
  ),
});

export interface FakeTranslationRow {
  language: string;
  imdb_id: string;
  title: string | null;
  description: string | null;
  checked_at: string;
}

export interface FakePosterRow {
  source: "tmdb" | "tvdb";
  imdb_id: string;
  poster: string | null;
  checked_at: string;
}

export interface FakeTitleCacheRequest {
  path: string;
  authorization: string | null;
  body: unknown;
}

/**
 * In-memory MSW double for the Cloudflare title-cache Worker HTTP API.
 * Tests configure `status`, `putStatus`, `networkError`, or `before` to
 * simulate outages, rate limits (429), failed writes, and slow responses
 * beyond the 1.5 s timeout.
 */
export class FakeTitleCacheWorker {
  readonly baseUrl: string;
  readonly token: string;
  readonly translations = new Map<string, FakeTranslationRow>();
  readonly posters = new Map<string, FakePosterRow>();
  readonly requests: FakeTitleCacheRequest[] = [];
  status: number | null = null;
  putStatus: number | null = null;
  networkError = false;
  before: ((path: string, request: Request) => Promise<void> | void) | null =
    null;

  constructor(
    baseUrl = "http://title-cache.test",
    token = "test-title-cache-token",
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
  }

  reset() {
    this.translations.clear();
    this.posters.clear();
    this.requests.length = 0;
    this.status = null;
    this.putStatus = null;
    this.networkError = false;
    this.before = null;
  }

  seedTranslation(row: FakeTranslationRow) {
    this.translations.set(`${row.language}:${row.imdb_id}`, row);
  }

  seedPoster(row: FakePosterRow) {
    this.posters.set(`${row.source}:${row.imdb_id}`, row);
  }

  private async handle(path: string, request: Request) {
    const authorization = request.headers.get("Authorization");
    const body: unknown = await request.json();
    this.requests.push({ path, authorization, body });

    await this.before?.(path, request);

    if (this.networkError) {
      return HttpResponse.error();
    }
    if (this.status !== null) {
      return HttpResponse.json({ error: "injected" }, { status: this.status });
    }
    if (this.putStatus !== null && path.endsWith("/put")) {
      return HttpResponse.json(
        { error: "injected" },
        { status: this.putStatus },
      );
    }
    if (authorization !== `Bearer ${this.token}`) {
      return HttpResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    switch (path) {
      case "/translations/get": {
        const { language, ids } = translationsGetBody.parse(body);
        const rows = ids.flatMap((id) => {
          const row = this.translations.get(`${language}:${id}`);
          return row
            ? [
                {
                  imdb_id: row.imdb_id,
                  title: row.title,
                  description: row.description,
                  checked_at: row.checked_at,
                },
              ]
            : [];
        });
        return HttpResponse.json({ rows });
      }
      case "/translations/put": {
        const { language, rows } = translationsPutBody.parse(body);
        let written = 0;
        for (const row of rows) {
          const key = `${language}:${row.imdb_id}`;
          const existing = this.translations.get(key);
          if (
            !existing ||
            existing.title !== row.title ||
            existing.description !== row.description ||
            row.checked_at > existing.checked_at
          ) {
            this.translations.set(key, { language, ...row });
            written += 1;
          }
        }
        return HttpResponse.json({ rows_written: written });
      }
      case "/posters/get": {
        const { source, ids } = postersGetBody.parse(body);
        const rows = ids.flatMap((id) => {
          const row = this.posters.get(`${source}:${id}`);
          return row
            ? [
                {
                  imdb_id: row.imdb_id,
                  poster: row.poster,
                  checked_at: row.checked_at,
                },
              ]
            : [];
        });
        return HttpResponse.json({ rows });
      }
      case "/posters/put": {
        const { source, rows } = postersPutBody.parse(body);
        let written = 0;
        for (const row of rows) {
          const key = `${source}:${row.imdb_id}`;
          const existing = this.posters.get(key);
          if (
            !existing ||
            existing.poster !== row.poster ||
            row.checked_at > existing.checked_at
          ) {
            this.posters.set(key, { source, ...row });
            written += 1;
          }
        }
        return HttpResponse.json({ rows_written: written });
      }
      default:
        return HttpResponse.json({ error: "not found" }, { status: 404 });
    }
  }

  get handlers() {
    return [
      http.post(`${this.baseUrl}/translations/get`, ({ request }) =>
        this.handle("/translations/get", request),
      ),
      http.post(`${this.baseUrl}/translations/put`, ({ request }) =>
        this.handle("/translations/put", request),
      ),
      http.post(`${this.baseUrl}/posters/get`, ({ request }) =>
        this.handle("/posters/get", request),
      ),
      http.post(`${this.baseUrl}/posters/put`, ({ request }) =>
        this.handle("/posters/put", request),
      ),
    ];
  }
}
