import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";

type Service = "imdb" | "tmdb" | "r2Read" | "r2Write" | "supabase";
interface Span {
  active: number;
  start: number;
  elapsed: number;
  calls: number;
}
interface Timing {
  mode: "invalid" | "first" | "page" | "search" | "filtered" | "new";
  result: "ok" | "queued" | "unavailable" | "ignored";
  cache: "unknown" | "cold" | "ready" | "expired";
  large?: boolean;
  spans: Map<Service, Span>;
  closed: boolean;
}

const requests = new AsyncLocalStorage<Timing>();

export function catalogTiming() {
  return requests.getStore();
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
  const { mode, result, cache, large } = timing;
  console.log(
    "catalog_timing",
    JSON.stringify({
      mode,
      result,
      cache,
      large,
      status: c.res.status,
      ms: Math.round(end - start),
      ...services,
    }),
  );
};
