import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";

type Service =
  | "imdb"
  | "tmdb"
  | "r2Read"
  | "r2Write"
  | "runtimeCache"
  | "supabase";

type CatalogCacheState = "unknown" | "cold" | "ready" | "expired";
export type CatalogCacheDetail =
  | "ready"
  | "stale_served"
  | "expired_blocking"
  | "invalidated"
  | "cold"
  | "first_page";
type CatalogAgeBucket = "fresh" | "stale_24h" | "stale_7d" | "stale_over_7d";
export type CatalogBlockingReason =
  | "cold"
  | "invalidated"
  | "over_7d"
  | "validation_uncertain"
  | "provider_sync"
  | "first_page_fallback"
  | "deleted_or_missing";

export interface SourceTimingDecision {
  provider: string;
  cache: Exclude<CatalogCacheState, "unknown">;
  cacheDetail: CatalogCacheDetail;
  ageBucket?: CatalogAgeBucket;
  shared: boolean;
  blockingReason?: CatalogBlockingReason;
  metaCount?: number;
}

interface Span {
  active: number;
  start: number;
  elapsed: number;
  calls: number;
}
interface Timing {
  mode: "invalid" | "first" | "page" | "search" | "filtered" | "new";
  result: "ok" | "queued" | "unavailable" | "ignored";
  cache: CatalogCacheState;
  cacheDetail?: CatalogCacheDetail;
  ageBucket?: CatalogAgeBucket;
  provider?: string;
  merged?: boolean;
  shared?: boolean;
  blockingReason?: CatalogBlockingReason;
  large?: boolean;
  spans: Map<Service, Span>;
  closed: boolean;
}

const requests = new AsyncLocalStorage<Timing>();

export function catalogTiming() {
  return requests.getStore();
}

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;

export function catalogAgeBucket(
  cachedAtMs: number,
  freshnessMs: number,
  now = Date.now(),
) {
  if (!Number.isFinite(cachedAtMs) || cachedAtMs <= 0) return undefined;
  const age = Math.max(0, now - cachedAtMs);
  if (age < freshnessMs) return "fresh" satisfies CatalogAgeBucket;
  if (age <= DAY_MS) return "stale_24h" satisfies CatalogAgeBucket;
  if (age <= WEEK_MS) return "stale_7d" satisfies CatalogAgeBucket;
  return "stale_over_7d" satisfies CatalogAgeBucket;
}

const CACHE_RANK: Record<Exclude<CatalogCacheState, "unknown">, number> = {
  ready: 0,
  expired: 1,
  cold: 2,
};

const DETAIL_RANK: Record<CatalogCacheDetail, number> = {
  ready: 0,
  stale_served: 1,
  first_page: 2,
  expired_blocking: 3,
  invalidated: 4,
  cold: 5,
};

const AGE_RANK: Record<CatalogAgeBucket, number> = {
  fresh: 0,
  stale_24h: 1,
  stale_7d: 2,
  stale_over_7d: 3,
};

/**
 * Aggregate per-source cache decisions (single or merged lists) onto the
 * current request timing without extra I/O or private identifiers.
 */
export function recordCatalogDecisions(
  timing: Timing | undefined,
  decisions: readonly SourceTimingDecision[],
  largeThreshold: number,
  finalMetaCount?: number,
) {
  if (!timing || decisions.length === 0) return;
  let cache = decisions[0].cache;
  let cacheDetail = decisions[0].cacheDetail;
  let ageBucket: CatalogAgeBucket | undefined;
  let shared = false;
  let blockingReason: CatalogBlockingReason | undefined;
  let knownCount = 0;
  let hasCount = false;
  const providers = new Set<string>();

  for (const decision of decisions) {
    providers.add(decision.provider);
    if (CACHE_RANK[decision.cache] > CACHE_RANK[cache]) cache = decision.cache;
    if (DETAIL_RANK[decision.cacheDetail] > DETAIL_RANK[cacheDetail]) {
      cacheDetail = decision.cacheDetail;
    }
    if (
      decision.ageBucket &&
      (!ageBucket || AGE_RANK[decision.ageBucket] > AGE_RANK[ageBucket])
    ) {
      ageBucket = decision.ageBucket;
    }
    if (decision.shared) shared = true;
    if (!blockingReason && decision.blockingReason) {
      blockingReason = decision.blockingReason;
    }
    if (decision.metaCount !== undefined) {
      knownCount += decision.metaCount;
      hasCount = true;
    }
  }

  timing.cache = cache;
  timing.cacheDetail = cacheDetail;
  timing.ageBucket = ageBucket;
  timing.provider = providers.size === 1 ? [...providers][0] : "mixed";
  timing.merged = decisions.length > 1;
  timing.shared = shared;
  timing.blockingReason = blockingReason;
  if (finalMetaCount !== undefined) {
    timing.large = finalMetaCount >= largeThreshold;
  } else if (hasCount) {
    timing.large = knownCount >= largeThreshold;
  }
}

/** Overlapping calls to the same service count once, up to the response. */
export async function timeCatalogCall<T>(
  service: Service,
  run: () => PromiseLike<T>,
) {
  const request = requests.getStore();
  if (!request || request.closed) return run();
  const span = request.spans.get(service) ?? {
    active: 0,
    start: 0,
    elapsed: 0,
    calls: 0,
  };
  request.spans.set(service, span);
  span.calls++;
  if (span.active++ === 0) span.start = performance.now();
  try {
    return await run();
  } finally {
    if (--span.active === 0) span.elapsed += performance.now() - span.start;
  }
}

export const measureCatalog: MiddlewareHandler = async (c, next) => {
  const start = performance.now();
  const timing: Timing = {
    mode: "invalid",
    result: "ignored",
    cache: "unknown",
    spans: new Map(),
    closed: false,
  };
  await requests.run(timing, next);
  timing.closed = true;
  const end = performance.now();
  const services: Record<string, number> = {};
  for (const [service, span] of timing.spans) {
    services[service] = Math.round(
      span.elapsed + (span.active ? end - span.start : 0),
    );
    services[service + "Calls"] = span.calls;
  }
  const {
    mode,
    result,
    cache,
    cacheDetail,
    ageBucket,
    provider,
    merged,
    shared,
    blockingReason,
    large,
  } = timing;
  console.log(
    "catalog_timing",
    JSON.stringify({
      mode,
      result,
      cache,
      ...(cacheDetail !== undefined ? { cacheDetail } : {}),
      ...(ageBucket !== undefined ? { ageBucket } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(merged !== undefined ? { merged } : {}),
      ...(shared !== undefined ? { shared } : {}),
      ...(blockingReason !== undefined ? { blockingReason } : {}),
      large,
      status: c.res.status,
      ms: Math.round(end - start),
      ...services,
    }),
  );
};
