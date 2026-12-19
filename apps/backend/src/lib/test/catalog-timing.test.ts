import { Hono } from "hono";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  catalogAgeBucket,
  catalogTiming,
  measureCatalog,
  recordCatalogDecisions,
  timeCatalogCall,
} from "../catalog-timing";

it("keeps timings separate across requests and only logs fixed labels and numbers", async () => {
  const app = new Hono();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const log = vi.spyOn(console, "log");
  try {
    app.get("/:key", measureCatalog, async (c) => {
      const timing = catalogTiming();
      if (!timing) throw new Error("Missing timing");
      if (c.req.param("key") === "hidden") {
        timing.cache = "ready";
        timing.large = true;
        started.resolve();
        await Promise.all([
          timeCatalogCall("r2Read", () => gate.promise),
          timeCatalogCall("r2Read", () => gate.promise),
        ]);
      } else {
        await timeCatalogCall("imdb", async () => {
          throw new Error("not for logs");
        }).catch(() => undefined);
      }
      timing.result = "ok";
      return c.json({ metas: [] });
    });
    const first = app.request("/hidden?search=secret");
    await started.promise;
    await app.request("/another");
    gate.resolve();
    await first;
    expect(log).toHaveBeenCalledTimes(2);
    const events = log.mock.calls.map(([name, value]) => {
      expect(name).toBe("catalog_timing");
      expect(value).not.toMatch(/hidden|another|secret|not for logs/u);
      const event: unknown = JSON.parse(String(value));
      return event;
    });
    expect(events[0]).toMatchObject({ imdbCalls: 1, cache: "unknown" });
    expect(events[0]).not.toHaveProperty("r2Read");
    expect(events[1]).toMatchObject({
      r2ReadCalls: 2,
      cache: "ready",
      large: true,
      status: 200,
    });
    expect(events[1]).not.toHaveProperty("imdb");
    expect(catalogTiming()).toBeUndefined();
  } finally {
    gate.resolve();
    log.mockRestore();
  }
});

describe("catalogAgeBucket and recordCatalogDecisions", () => {
  it("classifies cache age buckets around 24h and 7d boundaries", () => {
    const now = Date.parse("2026-12-10T12:00:00.000Z");
    const freshness = 10 * 60_000;
    const day = 24 * 60 * 60_000;
    expect(catalogAgeBucket(0, freshness, now)).toBeUndefined();
    expect(catalogAgeBucket(now - freshness + 1, freshness, now)).toBe("fresh");
    expect(catalogAgeBucket(now - freshness, freshness, now)).toBe("stale_24h");
    expect(catalogAgeBucket(now - day, freshness, now)).toBe("stale_24h");
    expect(catalogAgeBucket(now - day - 1, freshness, now)).toBe("stale_7d");
    expect(catalogAgeBucket(now - 7 * day, freshness, now)).toBe("stale_7d");
    expect(catalogAgeBucket(now - 7 * day - 1, freshness, now)).toBe(
      "stale_over_7d",
    );
  });

  it("aggregates single and cross-provider merged decisions without leaking private fields", async () => {
    const app = new Hono();
    const log = vi.spyOn(console, "log");
    try {
      app.get("/merged", measureCatalog, (c) => {
        const timing = catalogTiming();
        if (!timing) throw new Error("Missing timing");
        timing.mode = "first";
        recordCatalogDecisions(
          timing,
          [
            {
              provider: "imdb",
              cache: "ready",
              cacheDetail: "ready",
              ageBucket: "fresh",
              shared: false,
              metaCount: 600,
            },
            {
              provider: "trakt",
              cache: "expired",
              cacheDetail: "expired_blocking",
              ageBucket: "stale_7d",
              shared: true,
              blockingReason: "provider_sync",
              metaCount: 500,
            },
          ],
          1_000,
          1_050,
        );
        timing.result = "ok";
        return c.json({ metas: [] });
      });
      await app.request("/merged");
      const raw: unknown = log.mock.calls[0]?.[1];
      const parsed: unknown = JSON.parse(String(raw));
      expect(parsed).toMatchObject({
        mode: "first",
        result: "ok",
        cache: "expired",
        cacheDetail: "expired_blocking",
        ageBucket: "stale_7d",
        provider: "mixed",
        merged: true,
        shared: true,
        blockingReason: "provider_sync",
        large: true,
      });
    } finally {
      log.mockRestore();
    }
  });
});
