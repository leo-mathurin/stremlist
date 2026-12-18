import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vite-plus/test";
import { providerFetch } from "../../providers/http";
import { withReadPriority } from "../../providers/read-priority";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { TmdbLimiter, TmdbRateLimitedError } from "../tmdb-limiter";

const server = useMswServer();

function createFakeClock(start = 10_000) {
  let time = start;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      await Promise.resolve();
      time += ms;
    },
    sleeps,
  };
}

describe("TmdbLimiter", () => {
  it("wakes for an opening before background capacity returns", async () => {
    let now = 0;
    const wake = Promise.withResolvers<void>();
    const limiter = new TmdbLimiter({
      now: () => now,
      sleep: async (ms) => {
        await wake.promise;
        now += ms;
      },
    });
    await Promise.all(Array.from({ length: 10 }, () => limiter.acquire()));
    now = 250;
    const preparing = withReadPriority("background", () =>
      Promise.all(Array.from({ length: 21 }, () => limiter.acquire())),
    );
    const opening = limiter.acquire().then(() => now);
    wake.resolve();
    await expect(opening).resolves.toBe(1001);
    await preparing;
    expect(now).toBe(1251);
  });

  it("promotes a shared lookup once without promoting other queued titles", async () => {
    let now = 0;
    const wake = Promise.withResolvers<void>();
    const limiter = new TmdbLimiter({
      now: () => now,
      sleep: () => wake.promise,
    });
    const starts: number[] = [];
    const request = async (id: number) => {
      await limiter.acquire();
      starts.push(id);
    };
    const { unrelated, join } = await withReadPriority(
      "background",
      async () => {
        await Promise.all(Array.from({ length: 20 }, () => limiter.acquire()));
        const unrelated = request(1);
        const join = limiter.share(async () => {
          await request(2);
          await request(3);
        });
        void join();
        return { unrelated, join };
      },
    );
    expect(starts).toEqual([]);
    await Promise.all([join(), join()]);
    expect(starts).toEqual([2, 3]);
    now = 1001;
    wake.resolve();
    await unrelated;
    expect(starts).toEqual([2, 3, 1]);
  });

  it("uses the ten reserved slots immediately while background work is asleep", async () => {
    let now = 10_000;
    const wake = Promise.withResolvers<void>();
    const limiter = new TmdbLimiter({
      now: () => now,
      sleep: () => wake.promise,
    });
    const granted: string[] = [];
    const send = async (label: string) => {
      await limiter.acquire();
      granted.push(label);
    };
    const preparing = withReadPriority("background", () =>
      Promise.all(Array.from({ length: 21 }, () => send("background"))),
    );
    await Promise.resolve();
    expect(granted).toHaveLength(20);
    now += 120;
    const opening = Promise.all(Array.from({ length: 11 }, () => send("open")));
    await Promise.resolve();
    expect(granted.slice(20)).toEqual(Array(10).fill("open"));
    now += 881;
    wake.resolve();
    await Promise.all([preparing, opening]);
    expect(granted.slice(30)).toEqual(["open", "background"]);
  });

  it("returns expired lookups to background but honors a later caller for the same title", async () => {
    let now = 0;
    const wake = Promise.withResolvers<void>();
    const limiter = new TmdbLimiter({
      now: () => now,
      sleep: () => wake.promise,
    });
    await Promise.all(Array.from({ length: 30 }, () => limiter.acquire()));
    const started: number[] = [];
    const reads: (() => Promise<void>)[] = [];
    const first = limiter.withinBudget(2000, async () => {
      for (let i = 0; i < 25; i++) {
        reads.push(
          limiter.share(async () => {
            await limiter.acquire();
            started.push(i);
          }),
        );
      }
      await Promise.all(reads.map((read) => read()));
    });
    now = 500;
    const later = limiter.withinBudget(2000, reads[24]);
    now = 2001;
    const recent = Promise.all(
      Array.from({ length: 9 }, () => limiter.acquire()),
    );
    await Promise.resolve();
    expect(started).toContain(24);
    expect(started).toHaveLength(21);
    now = 3002;
    wake.resolve();
    await Promise.all([first, later, recent]);
    expect(new Set(started).size).toBe(25);
  });

  it("enforces the strict 30/s window per instance", async () => {
    const clock = createFakeClock();
    const limiter = new TmdbLimiter({
      limit: 30,
      windowMs: 1000,
      now: clock.now,
      sleep: clock.sleep,
    });

    const grantedAt: number[] = [];
    await Promise.all(
      Array.from({ length: 35 }, async () => {
        await limiter.acquire();
        grantedAt.push(clock.now());
      }),
    );

    expect(grantedAt.slice(0, 30)).toEqual(Array(30).fill(10_000));
    expect(grantedAt.slice(30)).toEqual(Array(5).fill(11_001));
  });

  it("prioritizes interactive requests before resuming the queued background read", async () => {
    const clock = createFakeClock();
    const limiter = new TmdbLimiter({
      limit: 1,
      windowMs: 1000,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.acquire();

    const order: string[] = [];
    const bgPromise = withReadPriority("background", () =>
      limiter.acquire(),
    ).then(() => order.push("warm"));
    const interactive = limiter.acquire().then(() => order.push("catalog"));
    await Promise.all([bgPromise, interactive]);
    expect(order).toEqual(["catalog", "warm"]);
    expect(clock.now()).toBeGreaterThanOrEqual(12_000);
  });

  it("suspends background requests immediately during a 429 Retry-After cooldown", async () => {
    const clock = createFakeClock();
    const limiter = new TmdbLimiter({
      limit: 30,
      windowMs: 1000,
      interactiveMaxWaitMs: 5000,
      now: clock.now,
      sleep: clock.sleep,
    });

    limiter.onRateLimited(2000);

    await expect(
      withReadPriority("background", () => limiter.acquire()),
    ).rejects.toMatchObject({
      name: "TmdbRateLimitedError",
      reason: "cooldown",
      retryAfterMs: 2000,
    });

    await withReadPriority("interactive", () => limiter.acquire());
    expect(clock.now()).toBe(12_000);

    await expect(
      withReadPriority("background", () => limiter.acquire()),
    ).resolves.toBeUndefined();
  });

  it("rejects interactive requests immediately when cooldown exceeds interactiveMaxWaitMs", async () => {
    const clock = createFakeClock();
    const limiter = new TmdbLimiter({
      limit: 30,
      windowMs: 1000,
      interactiveMaxWaitMs: 2000,
      now: clock.now,
      sleep: clock.sleep,
    });

    limiter.onRateLimited(10_000);

    await expect(
      withReadPriority("interactive", () => limiter.acquire()),
    ).rejects.toBeInstanceOf(TmdbRateLimitedError);
    expect(clock.sleeps).toEqual([]);
  });

  it("never waits infinitely when a queued interactive request exceeds its deadline", async () => {
    const clock = createFakeClock();
    const limiter = new TmdbLimiter({
      limit: 1,
      windowMs: 1000,
      interactiveMaxWaitMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.acquire();
    await expect(limiter.acquire()).rejects.toMatchObject({
      name: "TmdbRateLimitedError",
      reason: "timeout",
    });
  });

  it.each(["seconds", "date"])(
    "propagates 429 Retry-After as %s to the limiter",
    async (format) => {
      const clock = createFakeClock();
      const limiter = new TmdbLimiter({
        limit: 30,
        windowMs: 1000,
        interactiveMaxWaitMs: 5000,
        now: clock.now,
        sleep: clock.sleep,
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
