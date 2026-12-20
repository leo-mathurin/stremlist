import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { providerFetch } from "../../providers/http";
import { withReadPriority } from "../../providers/read-priority";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { TmdbLimiter, TmdbRateLimitedError } from "../tmdb-limiter";

const server = useMswServer();

afterEach(() => {
  vi.useRealTimers();
});

describe("TmdbLimiter", () => {
  it("enforces the 30/s window per instance", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({ limit: 30, windowMs: 1000 });

    const grantedAt: number[] = [];
    const pending = Promise.all(
      Array.from({ length: 35 }, async () => {
        await limiter.acquire();
        grantedAt.push(Date.now());
      }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(grantedAt).toHaveLength(30);
    await vi.advanceTimersByTimeAsync(1001);
    await pending;
    expect(grantedAt).toHaveLength(35);
    expect(grantedAt[30] - grantedAt[0]).toBeGreaterThanOrEqual(1000);
  });

  it("enforces a strict rolling window across window boundaries without 2x bursts", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({ limit: 30, windowMs: 1000 });

    const grantedAt: number[] = [];
    await Promise.all(
      Array.from({ length: 15 }, async () => {
        await limiter.acquire();
        grantedAt.push(Date.now());
      }),
    );
    await vi.advanceTimersByTimeAsync(600);
    const wave2 = Promise.all(
      Array.from({ length: 20 }, async () => {
        await limiter.acquire();
        grantedAt.push(Date.now());
      }),
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(grantedAt).toHaveLength(30);
    await vi.advanceTimersByTimeAsync(2);
    await wave2;
    expect(grantedAt).toHaveLength(35);
    for (let i = 0; i < grantedAt.length; i++) {
      const inRollingSecond = grantedAt.filter(
        (t) => t >= grantedAt[i] && t < grantedAt[i] + 1000,
      );
      expect(inRollingSecond.length).toBeLessThanOrEqual(30);
    }
  });

  it("demotes queued interactive waiters to background when their withinBudget deadline expires", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({
      limit: 1,
      windowMs: 1000,
      interactiveMaxWaitMs: 5000,
    });
    await limiter.acquire();

    const order: string[] = [];
    let expiredLookup: Promise<void> | undefined;
    const budget = limiter.withinBudget(200, () => {
      expiredLookup = limiter.acquire().then(() => {
        order.push("expired-caller");
      });
      return expiredLookup;
    });
    await vi.advanceTimersByTimeAsync(200);
    await budget;
    const freshInteractive = limiter.acquire().then(() => {
      order.push("fresh-interactive");
    });

    await vi.advanceTimersByTimeAsync(2500);
    await Promise.all([expiredLookup, freshInteractive]);
    expect(order).toEqual(["fresh-interactive", "expired-caller"]);
  });

  it("fast-fails already-queued interactive waiters when a 429 cooldown exceeds their deadline", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({
      limit: 1,
      windowMs: 1000,
      interactiveMaxWaitMs: 2000,
    });
    await limiter.acquire();

    const queued = limiter.acquire();
    const settled = queued.catch((error: unknown) => error);
    limiter.onRateLimited(5000);
    expect(await settled).toMatchObject({
      name: "TmdbRateLimitedError",
      reason: "cooldown",
    });
  });

  it("reserves headroom for interactive requests while background work is capped at 20/s", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({ limit: 30, windowMs: 1000 });

    const granted: string[] = [];
    const send = async (label: string) => {
      await limiter.acquire();
      granted.push(label);
    };

    const preparing = withReadPriority("background", () =>
      Promise.all(Array.from({ length: 21 }, () => send("background"))),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(granted).toHaveLength(20);

    const opening = Promise.all(Array.from({ length: 10 }, () => send("open")));
    await vi.advanceTimersByTimeAsync(0);
    expect(granted.slice(20)).toEqual(Array(10).fill("open"));

    await vi.advanceTimersByTimeAsync(1001);
    await Promise.all([preparing, opening]);
    expect(granted).toHaveLength(31);
  });

  it("prioritizes interactive requests ahead of queued background reads", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({ limit: 1, windowMs: 1000 });

    await limiter.acquire();

    const order: string[] = [];
    const bgPromise = withReadPriority("background", () =>
      limiter.acquire(),
    ).then(() => order.push("warm"));
    const interactive = limiter.acquire().then(() => order.push("catalog"));

    await vi.advanceTimersByTimeAsync(2002);
    await Promise.all([bgPromise, interactive]);
    expect(order).toEqual(["catalog", "warm"]);
  });

  it("suspends background requests immediately during a 429 Retry-After cooldown", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({
      limit: 30,
      windowMs: 1000,
      interactiveMaxWaitMs: 5000,
    });

    limiter.onRateLimited(2000);

    await expect(
      withReadPriority("background", () => limiter.acquire()),
    ).rejects.toMatchObject({
      name: "TmdbRateLimitedError",
      reason: "cooldown",
    });

    let granted = false;
    const interactive = withReadPriority("interactive", () =>
      limiter.acquire().then(() => {
        granted = true;
      }),
    );
    await vi.advanceTimersByTimeAsync(1999);
    expect(granted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await interactive;
    expect(granted).toBe(true);

    await expect(
      withReadPriority("background", () => limiter.acquire()),
    ).resolves.toBeUndefined();
  });

  it("rejects interactive requests immediately when cooldown exceeds interactiveMaxWaitMs", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({
      limit: 30,
      windowMs: 1000,
      interactiveMaxWaitMs: 2000,
    });

    limiter.onRateLimited(10_000);

    await expect(
      withReadPriority("interactive", () => limiter.acquire()),
    ).rejects.toBeInstanceOf(TmdbRateLimitedError);
  });

  it("rejects a queued interactive request when it exceeds its deadline", async () => {
    vi.useFakeTimers();
    const limiter = new TmdbLimiter({
      limit: 1,
      windowMs: 1000,
      interactiveMaxWaitMs: 500,
    });

    await limiter.acquire();
    const second = limiter.acquire();
    const settled = second.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    expect(await settled).toMatchObject({
      name: "TmdbRateLimitedError",
      reason: "timeout",
    });
  });

  it.each(["seconds", "date"])(
    "propagates 429 Retry-After as %s to the limiter",
    async (format) => {
      const limiter = new TmdbLimiter({
        limit: 30,
        windowMs: 1000,
        interactiveMaxWaitMs: 5000,
      });

      let calls = 0;
      server.use(
        http.get("https://api.example.test/tmdb", () => {
          calls++;
          if (calls === 1) {
            return new HttpResponse("rate limited", {
              status: 429,
              headers: {
                "Retry-After":
                  format === "date"
                    ? new Date(Date.now() + 20_000).toUTCString()
                    : "15",
              },
            });
          }
          return HttpResponse.json({ ok: true });
        }),
      );

      const response = await providerFetch("https://api.example.test/tmdb", {
        limiter,
      });
      expect(response.status).toBe(429);

      await expect(
        withReadPriority("background", () =>
          providerFetch("https://api.example.test/tmdb", { limiter }),
        ),
      ).rejects.toMatchObject({
        name: "TmdbRateLimitedError",
        reason: "cooldown",
      });
      expect(calls).toBe(1);
    },
  );
});
