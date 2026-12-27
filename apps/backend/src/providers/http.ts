import { ADDON_VERSION } from "@stremlist/shared/constants";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import { z } from "zod";
import { LruCache } from "../lib/lru";
import { SourceUnavailableError } from "./types";
import type { ConnectionAccess } from "./types";

const STREMLIST_USER_AGENT = `Stremlist/${ADDON_VERSION} (+https://stremlist.com)`;

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_MS = 10_000;

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, url: string) {
    super(`HTTP ${status} from ${new URL(url).host}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

/** Upstream server error reported inside a 2xx API payload (such as GraphQL). */
export class ProviderServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderServerError";
  }
}

/**
 * A small in-process limiter: at most `limit` requests per `windowMs`, per
 * serverless instance. It protects Provider quotas from bursts (a prewarm of
 * many Lists, a big paginated list). It is not a global quota.
 */
export class RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly timestamps: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  acquire() {
    const next = this.queue.then(async () => {
      for (;;) {
        const now = Date.now();
        while (
          this.timestamps.length > 0 &&
          now - this.timestamps[0] >= this.windowMs
        ) {
          this.timestamps.shift();
        }
        if (this.timestamps.length < this.limit) {
          this.timestamps.push(now);
          return;
        }
        await sleep(this.windowMs - (now - this.timestamps[0]) + 1);
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * Like `RateLimiter`, for a quota that a Provider counts over minutes: up to
 * `burst` requests go at once, then `perSecond`. A window of `n` seconds never
 * holds more than `burst + n * perSecond` requests, so a short burst does not
 * wait and a long one keeps moving.
 */
export class BurstLimiter {
  private readonly burst: number;
  private readonly perSecond: number;
  private available: number;
  private updatedAt = Date.now();
  private queue: Promise<void> = Promise.resolve();

  constructor(burst: number, perSecond: number) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.available = burst;
  }

  private refill() {
    const now = Date.now();
    const elapsed = Math.max(now - this.updatedAt, 0) / 1000;
    this.updatedAt = now;
    this.available = Math.min(
      this.burst,
      this.available + elapsed * this.perSecond,
    );
  }

  acquire() {
    const next = this.queue.then(async () => {
      this.refill();
      while (this.available < 1) {
        await sleep(Math.ceil(((1 - this.available) / this.perSecond) * 1000));
        this.refill();
      }
      this.available -= 1;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Limiters for each key (a user, a token): one key's backlog never delays
 * another key's calls. Past `maxKeys`, the least recently used are dropped.
 */
export function limitersByKey<T>(create: () => T, maxKeys = 1000) {
  const byKey = new LruCache<string, T>({ maxEntries: maxKeys });
  return (key: string) => {
    let limiters = byKey.get(key);
    if (!limiters) {
      limiters = create();
      byKey.set(key, limiters);
    }
    return limiters;
  };
}

/**
 * Limiters for each Provider user, for quotas that a Provider counts per
 * user. They are keyed by the Provider username, or by the Account when the
 * username is unknown, so such users never share one.
 */
export function limitersPerUser<T>(create: () => T, maxUsers = 1000) {
  const forKey = limitersByKey(create, maxUsers);
  return (connection: Pick<ConnectionAccess, "accountId" | "username">) =>
    forKey(
      connection.username
        ? `user:${connection.username.toLowerCase()}`
        : `account:${connection.accountId}`,
    );
}

interface RequestLimiter {
  acquire(): Promise<void>;
  onRateLimited?(retryAfterMs: number | null): void;
}

export interface ProviderFetchOptions extends RequestInit {
  limiter?: RequestLimiter;
  timeoutMs?: number;
  /** Retry once after a 429 whose Retry-After is short enough. */
  retryOn429?: boolean;
  /** Query parameters to set on the URL (they replace ones with the same name). */
  query?: Record<string, string>;
  /** A JSON body: sent with `Content-Type: application/json`. */
  json?: unknown;
  /** An OAuth access token, sent as `Authorization: Bearer …` when not empty. */
  bearer?: string;
}

function withQuery(url: string, query: Record<string, string> = {}) {
  const entries = Object.entries(query);
  if (entries.length === 0) return url;
  const target = new URL(url);
  for (const [key, value] of entries) target.searchParams.set(key, value);
  return target.toString();
}

function parseRetryAfterMs(header: string | null) {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

/**
 * fetch() for Provider APIs: identifying User-Agent, timeout, optional rate
 * limiter, and one retry on 429 when the Provider asks for a short wait.
 */
export async function providerFetch(
  url: string,
  options: ProviderFetchOptions = {},
) {
  const {
    limiter,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retryOn429 = true,
    query,
    json,
    bearer,
    ...init
  } = options;
  const headers = new Headers(init.headers);
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", STREMLIST_USER_AGENT);
  }
  if (bearer) headers.set("Authorization", `Bearer ${bearer}`);
  if (json !== undefined) {
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    init.body = JSON.stringify(json);
  }
  const target = withQuery(url, query);

  for (let attempt = 0; ; attempt++) {
    await limiter?.acquire();
    const response = await fetch(target, {
      ...init,
      headers,
      signal: init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 429) return response;
    const header = response.headers.get("Retry-After");
    const retryAfterMs = limiter?.onRateLimited
      ? parseRetryAfterMs(header)
      : Number(header) * 1000;
    limiter?.onRateLimited?.(retryAfterMs);
    if (
      !retryOn429 ||
      attempt > 0 ||
      !Number.isFinite(retryAfterMs) ||
      retryAfterMs === null ||
      retryAfterMs > MAX_RETRY_AFTER_MS
    )
      return response;
    await sleep(Math.max(retryAfterMs, 500));
  }
}

/** The response when it is 2xx; otherwise an HttpError with its body. */
export async function ensureOk(response: Response, url: string) {
  if (!response.ok) {
    throw new HttpError(
      response.status,
      await response.text().catch(() => ""),
      url,
    );
  }
  return response;
}

/**
 * The Source list state that an HttpError status means, with `reasons` from
 * status to reason. Other statuses and other errors come back unchanged.
 */
export function sourceErrorFromHttp(
  error: unknown,
  reasons: Partial<Record<number, SourceProblemReason>>,
  message: (reason: SourceProblemReason, error: HttpError) => string = (
    _reason,
    httpError,
  ) => httpError.message,
) {
  if (!(error instanceof HttpError)) return error;
  const reason = reasons[error.status];
  return reason
    ? new SourceUnavailableError(reason, message(reason, error))
    : error;
}

/**
 * providerFetch() that parses JSON and throws HttpError on non-2xx. The
 * caller parses `data` into the shape it expects.
 */
export async function providerFetchJson(
  url: string,
  options: ProviderFetchOptions = {},
) {
  const response = await ensureOk(await providerFetch(url, options), url);
  const data: unknown = await response.json();
  return { data, response };
}

function graphqlResponseSchema<T>(data: z.ZodType<T>) {
  return z.object({
    data: data.nullish(),
    errors: z
      .array(
        z.object({
          message: z.string(),
          extensions: z.object({ code: z.string().optional() }).optional(),
        }),
      )
      .optional(),
  });
}

/**
 * POST a GraphQL query. Throws HttpError on non-2xx. GraphQL errors stay in
 * the result, because some APIs use them for expected states (a private or
 * deleted list) that the caller maps to a reason.
 */
export async function graphqlRequest<T>(
  url: string,
  query: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T>,
  options: ProviderFetchOptions = {},
) {
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  const { data } = await providerFetchJson(url, {
    ...options,
    method: "POST",
    headers,
    json: { query, variables },
  });
  return graphqlResponseSchema(schema).parse(data);
}
