import { Hono } from "hono";
import { expect, it, vi } from "vite-plus/test";
import {
  catalogTiming,
  measureCatalog,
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
