import { http, HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { encryptSecret } from "../../../lib/crypto";
import {
  seedConnection,
  useTestEncryptionKey,
} from "../../../test/helpers/account.fixture";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import {
  db,
  resetRpc,
  rpcCalls,
  rpcCallsOf,
  rpcHandlers,
} from "../../../test/helpers/mock-supabase";
import { r2Objects, resetR2 } from "../../../test/helpers/r2.test-utils";
import { connectionRpcs } from "../../../test/helpers/supabase/connection-rpcs";
import { rpcError } from "../../../test/helpers/supabase/rpc";
import { runWatchCron } from "../cron";
import { linkOf } from "../state";

const server = useMswServer();
useTestEncryptionKey();

interface Heartbeat {
  url: string;
  method: string;
  body: string;
}

const heartbeats: Heartbeat[] = [];

function allLanesDue(simklBacklogSeconds = 0) {
  return {
    data: {
      reads_due: true,
      writes_due: true,
      simkl_writes_due: true,
      simkl_backlog_seconds: simklBacklogSeconds,
    },
    error: null,
  };
}

beforeEach(() => {
  heartbeats.length = 0;
  resetRpc();
  resetR2();
  for (const name of [
    "claim_watch_reads",
    "claim_watch_writes",
    "claim_sweep_slots",
    "watch_sweep_accounts",
  ]) {
    rpcHandlers.set(name, () => ({ data: [], error: null }));
  }
  rpcHandlers.set("watch_cron_preflight", () => allLanesDue());
  rpcHandlers.set("take_simkl_slots", () =>
    rpcError("canceling statement due to lock timeout"),
  );
  server.use(
    http.all("https://uptime.betterstack.com/*", async ({ request }) => {
      heartbeats.push({
        url: request.url,
        method: request.method,
        body: await request.text(),
      });
      return new HttpResponse(null, { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRpc();
  resetR2();
  db.reset();
});

describe("the Watch tracking cron", () => {
  it("claims queued writes while native reads are still running", async () => {
    const released = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    let readsPending = true;
    let writesClaimedDuringRead = false;
    rpcHandlers.set("claim_watch_reads", async () => {
      reading.resolve();
      await released.promise;
      return { data: [], error: null };
    });
    rpcHandlers.set("claim_watch_writes", () => {
      writesClaimedDuringRead = readsPending;
      writing.resolve();
      return { data: [], error: null };
    });
    const running = runWatchCron();
    try {
      await reading.promise;
      await writing.promise;
      expect(writesClaimedDuringRead).toBe(true);
    } finally {
      readsPending = false;
      released.resolve();
      await running;
    }
  });

  it("reports the message of a Supabase error to Better Stack", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);

    const report = await runWatchCron();

    expect(report.errors).toEqual([
      "simkl writes: canceling statement due to lock timeout",
    ]);
    expect(heartbeats).toEqual([
      {
        url: `${heartbeat}/fail`,
        method: "POST",
        body: "simkl writes: canceling statement due to lock timeout",
      },
    ]);
  });

  it("does not fail the heartbeat for Titles that the Destination does not know", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
    rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));
    seedConnection("sl_watcher", "mdblist");
    let claimed = false;
    rpcHandlers.set("claim_watch_writes", (args) => {
      if (claimed || args.p_provider !== "simkl" || !args.p_exclude)
        return { data: [], error: null };
      claimed = true;
      const rows = Array.from({ length: 105 }, (_, index) => ({
        id: index + 1,
        kind: "watched",
        account_id: "sl_watcher",
        provider: "mdblist",
        imdb_id: "tt4644488",
        item_type: "series",
        season: 1,
        episode: index + 1,
        watched_at: "2026-11-24T20:40:00.000Z",
        attempts: 0,
        first_failed_at: null,
        uncertain: false,
      }));
      for (const row of rows)
        db.getTable("watch_writes").push({
          ...row,
          lease_token: args.p_lease_token,
        });
      return { data: rows, error: null };
    });
    rpcHandlers.set("finish_watch_writes", () => ({ data: null, error: null }));
    server.use(
      http.get(
        "https://v3-cinemeta.strem.io/meta/series/:file",
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.post("https://api.mdblist.com/sync/watched", () =>
        HttpResponse.json({ not_found: { shows: 1 } }),
      ),
    );

    const report = await runWatchCron();

    expect(report.writes).toMatchObject({ sent: 0, failed: 0, gaveUp: 105 });
    expect(rpcCallsOf("finish_watch_writes")).toMatchObject([
      {
        p_rows: Array.from({ length: 105 }, () => ({
          done: false,
          error: "not_found",
        })),
      },
    ]);
    expect(heartbeats).toEqual([{ url: heartbeat, method: "GET", body: "" }]);
  });

  it.each([400, 503])(
    "distinguishes rejected credentials from a token service outage (HTTP %i)",
    async (status) => {
      vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
      const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
      vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
      rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));
      seedConnection("sl_watcher", "mdblist", {
        expiresAt: new Date(0),
        refreshToken: "refresh",
      });
      const allClaimed = Promise.withResolvers<void>();
      rpcHandlers.set("claim_connection_refresh", (args) => {
        const claim = connectionRpcs.claim_connection_refresh(args);
        if (rpcCallsOf("claim_connection_refresh").length === 6)
          allClaimed.resolve();
        return claim;
      });
      server.use(
        http.post("https://api.mdblist.com/oauth/token/", async () => {
          await allClaimed.promise;
          return status === 400
            ? HttpResponse.json({ error: "invalid_grant" }, { status })
            : new HttpResponse(null, { status });
        }),
        http.get(
          "https://v3-cinemeta.strem.io/meta/series/:file",
          () => new HttpResponse(null, { status: 404 }),
        ),
      );
      claimEpisodes("mdblist", 0, true);

      const report = await runWatchCron();

      expect(rpcCallsOf("claim_connection_refresh")).toHaveLength(6);
      expect(rpcCallsOf("release_connection_refresh")).toHaveLength(1);

      expect(report.writes).toMatchObject({
        failed: 6,
        needsRenewal: status === 400 ? 6 : 0,
      });
      expect(rpcCallsOf("finish_watch_writes")).toMatchObject([
        {
          p_rows: Array.from({ length: 6 }, () => ({
            done: false,
            error: status === 400 ? "needs_renewal" : "provider_error",
          })),
        },
      ]);
      expect(heartbeats).toEqual([
        status === 400
          ? { url: heartbeat, method: "GET", body: "" }
          : {
              url: `${heartbeat}/fail`,
              method: "POST",
              body: "6 Destination writes failed, 0 sent",
            },
      ]);
    },
  );

  it.each([true, false])(
    "distinguishes expired Stremio sessions from upstream errors (expired %s)",
    async (expired) => {
      const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
      vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
      rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));
      const auth = encryptSecret("session");
      const now = new Date().toISOString();
      let claimed = false;
      rpcHandlers.set("claim_watch_reads", () => {
        if (claimed) return { data: [], error: null };
        claimed = true;
        return {
          data: Array.from({ length: 10 }, (_, i) => ({
            account_id: "sl_watcher",
            item_id: `tt100000${i}`,
            item_type: "movie",
            video_id: `tt100000${i}`,
            due_at: now,
            generation: 1,
            phase: "flip",
            cycle_started_at: now,
            expected_flip_at: null,
            expected_end_at: null,
            start_state: null,
            last_time_watched: null,
            last_moved_at: null,
            reads: 1,
            failures: 0,
            auth_key: auth,
            baseline_at: now,
            stremio_trakt: false,
            destinations: [],
          })),
          error: null,
        };
      });
      rpcHandlers.set("finish_watch_reads", () => ({ data: 10, error: null }));
      server.use(
        http.post("https://api.strem.io/api/datastoreGet", () =>
          expired
            ? HttpResponse.json({ error: { code: 1 } })
            : new HttpResponse(null, { status: 503 }),
        ),
      );
      const report = await runWatchCron();
      expect(report.reads).toMatchObject({
        failed: 10,
        expiredSessions: expired ? 10 : 0,
      });
      expect(heartbeats).toEqual([
        expired
          ? { url: heartbeat, method: "GET", body: "" }
          : {
              url: `${heartbeat}/fail`,
              method: "POST",
              body: "10 of 10 Stremio reads failed",
            },
      ]);
    },
  );

  it("sends no ping for a step that only lost its connection to a reset", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    const reset =
      "TypeError: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
    rpcHandlers.set("watch_cron_preflight", () => rpcError(reset));
    rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));

    const report = await runWatchCron();

    expect(report).toMatchObject({
      ok: false,
      errors: [],
      resets: [`preflight: ${reset}`],
    });
    expect(heartbeats).toEqual([]);

    rpcHandlers.set("take_simkl_slots", () =>
      rpcError("canceling statement due to lock timeout"),
    );
    await runWatchCron();
    expect(heartbeats).toEqual([
      {
        url: `${heartbeat}/fail`,
        method: "POST",
        body: `simkl writes: canceling statement due to lock timeout\npreflight: ${reset}`,
      },
    ]);
  });

  it("sends no ping when Destination writes only lost their connection to a reset", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    seedConnection("sl_watcher", "simkl");
    rpcHandlers.set("take_simkl_slots", () => ({
      data: [{ granted: 1, first_slot_at: new Date().toISOString(), rate: 1 }],
      error: null,
    }));
    rpcHandlers.set("return_simkl_slots", () => ({ data: null, error: null }));
    claimEpisodes("simkl", 0);
    rpcHandlers.set("claim_simkl_write", () => rpcError(RESET));

    const report = await runWatchCron();

    expect(report.simkl).toMatchObject({ sent: 0, failed: 0, resets: 6 });
    expect(rpcCallsOf("finish_watch_writes")).toMatchObject([
      {
        p_rows: Array.from({ length: 6 }, () => ({
          done: false,
          error: "provider_error",
        })),
      },
    ]);
    expect(heartbeats).toEqual([]);
  });

  it("sends no ping when the Connection lookup of a write lost its connection to a reset", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
    rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));
    claimEpisodes("mdblist", 0);
    db.tableErrors.set("connections", RESET);

    const report = await runWatchCron();

    expect(report.writes).toMatchObject({ sent: 0, failed: 0, resets: 6 });
    expect(heartbeats).toEqual([]);
  });

  it("fails the heartbeat when a write lost its connection to a reset from its third attempt", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    seedConnection("sl_watcher", "simkl");
    rpcHandlers.set("take_simkl_slots", () => ({
      data: [{ granted: 1, first_slot_at: new Date().toISOString(), rate: 1 }],
      error: null,
    }));
    rpcHandlers.set("return_simkl_slots", () => ({ data: null, error: null }));
    claimEpisodes("simkl", 2);
    rpcHandlers.set("claim_simkl_write", () => rpcError(RESET));

    const report = await runWatchCron();

    expect(report.simkl).toMatchObject({ sent: 0, failed: 6, resets: 0 });
    expect(heartbeats).toEqual([
      {
        url: `${heartbeat}/fail`,
        method: "POST",
        body: "6 Destination writes failed, 0 sent",
      },
    ]);
  });
});

describe("the Watch tracking cron preflight", () => {
  const past = () => new Date(Date.now() - 1000).toISOString();
  const future = () => new Date(Date.now() + 60_000).toISOString();

  beforeEach(() => {
    rpcHandlers.delete("watch_cron_preflight");
    rpcHandlers.set("claim_sweep_slots", () => ({
      data: [{ slot: 0, slot_at: new Date().toISOString() }],
      error: null,
    }));
    rpcHandlers.set("watch_sweep_accounts", () => ({ data: [], error: null }));
    rpcHandlers.set("take_simkl_slots", () => ({
      data: [{ granted: 1, first_slot_at: new Date().toISOString(), rate: 1 }],
      error: null,
    }));
    rpcHandlers.set("return_simkl_slots", () => ({ data: null, error: null }));
  });

  it("makes only preflight, claim_sweep_slots and watch_sweep_accounts on an idle minute", async () => {
    db.getTable("watch_reads").push(
      { due_at: future(), locked_until: "-infinity" },
      { due_at: past(), locked_until: future() },
    );
    db.getTable("watch_writes").push(
      { provider: "trakt", due_at: future(), locked_until: "-infinity" },
      { provider: "trakt", due_at: past(), locked_until: future() },
      { provider: "simkl", due_at: future(), locked_until: "-infinity" },
      { provider: "simkl", due_at: past(), locked_until: future() },
    );

    const report = await runWatchCron();

    expect(report.ok).toBe(true);
    expect(rpcCalls.map((call) => call.name)).toEqual([
      "watch_cron_preflight",
      "claim_sweep_slots",
      "watch_sweep_accounts",
    ]);
  });

  it("runs only the reads lane when only reads are due (including expired leases)", async () => {
    db.getTable("watch_reads").push({
      due_at: past(),
      locked_until: past(),
    });

    const report = await runWatchCron();

    expect(report.ok).toBe(true);
    expect(rpcCalls.map((call) => call.name)).toEqual([
      "watch_cron_preflight",
      "claim_watch_reads",
      "claim_sweep_slots",
      "watch_sweep_accounts",
    ]);
  });

  it("runs only the non-Simkl writes lane when only non-Simkl writes are due", async () => {
    db.getTable("watch_writes").push({
      provider: "trakt",
      due_at: past(),
      locked_until: "-infinity",
    });

    const report = await runWatchCron();

    expect(report.ok).toBe(true);
    expect(rpcCalls.map((call) => call.name)).toEqual([
      "watch_cron_preflight",
      "claim_watch_writes",
      "claim_sweep_slots",
      "watch_sweep_accounts",
    ]);
    expect(rpcCallsOf("claim_watch_writes")).toMatchObject([
      { p_provider: "simkl", p_exclude: true },
    ]);
  });

  it("runs only the Simkl writes lane when only Simkl writes are due", async () => {
    db.getTable("watch_writes").push({
      provider: "simkl",
      due_at: past(),
      locked_until: "-infinity",
      detected_at: past(),
      attempts: 0,
    });

    const report = await runWatchCron();

    expect(report.ok).toBe(true);
    expect(rpcCalls.map((call) => call.name)).toContain("watch_cron_preflight");
    expect(rpcCalls.map((call) => call.name)).toContain("take_simkl_slots");
    expect(rpcCalls.map((call) => call.name)).toContain("return_simkl_slots");
    expect(rpcCalls.map((call) => call.name)).toContain("claim_sweep_slots");
    expect(rpcCalls.map((call) => call.name)).toContain("watch_sweep_accounts");
    expect(rpcCallsOf("claim_watch_reads")).toEqual([]);
    expect(rpcCallsOf("claim_watch_writes")).toMatchObject([
      { p_provider: "simkl", p_exclude: false },
    ]);
  });

  it("runs every lane when preflight fails", async () => {
    rpcHandlers.set("watch_cron_preflight", () =>
      rpcError("statement timeout"),
    );

    const report = await runWatchCron();

    expect(report.ok).toBe(false);
    expect(report.errors).toEqual(["preflight: statement timeout"]);
    const names = rpcCalls.map((call) => call.name);
    expect(names).toContain("watch_cron_preflight");
    expect(names).toContain("claim_watch_reads");
    expect(names).toContain("take_simkl_slots");
    expect(names).toContain("claim_sweep_slots");
    expect(names).toContain("watch_sweep_accounts");
    expect(rpcCallsOf("claim_watch_writes")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ p_provider: "simkl", p_exclude: true }),
        expect.objectContaining({ p_provider: "simkl", p_exclude: false }),
      ]),
    );
  });

  it("still runs fresh writes when reads detect titles even if writes_due was false", async () => {
    const sealed = encryptSecret("stremio-auth-key");
    const accountId = "sl_freshwrites000000000001";
    db.getTable("watch_reads").push({
      due_at: past(),
      locked_until: "-infinity",
    });
    r2Objects.set(
      `watch/${accountId}/state.json`,
      JSON.stringify({
        link: linkOf(sealed),
        checkedAt: 0,
        savedAt: 0,
        movies: [],
        series: {},
      }),
    );
    let readClaimed = false;
    rpcHandlers.set("claim_watch_reads", () => {
      if (readClaimed) return { data: [], error: null };
      readClaimed = true;
      return {
        data: [
          {
            account_id: accountId,
            item_id: "tt0111161",
            item_type: "movie",
            video_id: "tt0111161",
            due_at: past(),
            generation: 1,
            phase: "flip",
            cycle_started_at: past(),
            expected_flip_at: past(),
            expected_end_at: future(),
            start_state: { timesWatched: 0 },
            last_time_watched: null,
            last_moved_at: null,
            reads: 1,
            failures: 0,
            auth_key: sealed,
            baseline_at: past(),
            stremio_trakt: false,
            destinations: ["mdblist"],
          },
        ],
        error: null,
      };
    });
    rpcHandlers.set("finish_watch_reads", () => ({ data: 1, error: null }));
    rpcHandlers.set("queue_watch_writes", () => ({ data: 1, error: null }));
    server.use(
      http.post("https://api.strem.io/api/datastoreGet", () =>
        HttpResponse.json({
          result: [
            {
              _id: "tt0111161",
              type: "movie",
              _mtime: past(),
              state: {
                timesWatched: 1,
                lastWatched: "2026-11-24T20:40:00.000Z",
                timeWatched: 0,
                duration: 0,
              },
            },
          ],
        }),
      ),
    );

    const report = await runWatchCron();

    expect(report.ok).toBe(true);
    expect(report.reads?.detected).toBe(1);
    expect(rpcCallsOf("claim_watch_writes")).toMatchObject([
      { p_provider: "simkl", p_exclude: true },
    ]);
  });

  it("feeds the Simkl backlog age from preflight to the heartbeat and fast rate", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000).toISOString();
    db.getTable("watch_writes").push({
      provider: "simkl",
      due_at: elevenMinutesAgo,
      locked_until: future(),
      detected_at: elevenMinutesAgo,
      attempts: 0,
    });

    const idleReport = await runWatchCron();

    expect(idleReport.simklBacklogSeconds).toBeGreaterThanOrEqual(660);
    expect(rpcCallsOf("take_simkl_slots")).toEqual([]);
    expect(heartbeats).toEqual([
      {
        url: `${heartbeat}/fail`,
        method: "POST",
        body: "The oldest Simkl write waits 11 min",
      },
    ]);

    db.getTable("watch_writes")[0].locked_until = "-infinity";
    await runWatchCron();
    expect(rpcCallsOf("take_simkl_slots")).toMatchObject([{ p_rate: 3 }]);
  });

  it("measures Simkl backlog from due_at so a bulk write deferred by capPerDestination does not alert", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    const twentyMinutesAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    db.getTable("watch_writes").push({
      provider: "simkl",
      due_at: past(),
      locked_until: "-infinity",
      detected_at: twentyMinutesAgo,
      attempts: 0,
    });

    const report = await runWatchCron();

    expect(report.simklBacklogSeconds).toBeLessThan(60);
    expect(rpcCallsOf("take_simkl_slots")).toMatchObject([{ p_rate: 1 }]);
    expect(heartbeats).toEqual([{ url: heartbeat, method: "GET", body: "" }]);
  });

  it("skips the heartbeat ping on a transient Cloudflare 522 from Supabase", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    const cf522 =
      "<!DOCTYPE html><title>supabase.co | 522: Connection timed out</title>";
    rpcHandlers.set("watch_cron_preflight", () => rpcError(cf522));

    const report = await runWatchCron();

    expect(report).toMatchObject({
      ok: false,
      errors: [],
      resets: [`preflight: ${cf522}`],
    });
    expect(heartbeats).toEqual([]);
  });

  it("preserves Supabase HTTP 502 status with a plain Bad Gateway body as transient", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    const rest = new URL("/rest/v1/", process.env.SUPABASE_URL).href;
    server.use(
      http.post(
        `${rest}rpc/watch_cron_preflight`,
        () => new HttpResponse("Bad Gateway", { status: 502 }),
      ),
    );

    const report = await runWatchCron();

    expect(report).toMatchObject({
      ok: false,
      errors: [],
      resets: ["preflight: Bad Gateway"],
    });
    expect(heartbeats).toEqual([]);
  });

  it("treats transient Supabase 522 errors during per-write connection lookup as resets", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
    rpcHandlers.set("watch_cron_preflight", () => allLanesDue());
    rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));
    claimEpisodes("mdblist", 0, true);
    const rest = new URL("/rest/v1/", process.env.SUPABASE_URL).href;
    server.use(
      http.get(
        `${rest}connections`,
        () => new HttpResponse("Connection timed out", { status: 522 }),
      ),
    );

    const report = await runWatchCron();

    expect(report.writes).toMatchObject({ sent: 0, failed: 0, resets: 6 });
    expect(heartbeats).toEqual([]);
  });

  it("still fails the heartbeat on a PostgreSQL 53100 disk-full 503 from PostgREST", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    const rest = new URL("/rest/v1/", process.env.SUPABASE_URL).href;
    server.use(
      http.post(`${rest}rpc/watch_cron_preflight`, () =>
        HttpResponse.json(
          {
            code: "53100",
            details: null,
            hint: null,
            message: "could not extend file: No space left on device",
          },
          { status: 503 },
        ),
      ),
    );

    const report = await runWatchCron();

    expect(report).toMatchObject({
      ok: false,
      errors: ["preflight: could not extend file: No space left on device"],
      resets: [],
    });
    expect(heartbeats).toEqual([
      {
        url: `${heartbeat}/fail`,
        method: "POST",
        body: "preflight: could not extend file: No space left on device",
      },
    ]);
  });

  it("treats a Supabase plain-object TimeoutError on preflight as a transient reset", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    rpcHandlers.set("watch_cron_preflight", () => ({
      data: null,
      error: {
        message: "TimeoutError: The operation was aborted due to timeout",
        details: "",
        hint: "",
        code: "",
      },
    }));

    const report = await runWatchCron();

    expect(report).toMatchObject({
      ok: false,
      errors: [],
      resets: [
        "preflight: TimeoutError: The operation was aborted due to timeout",
      ],
    });
    expect(heartbeats).toEqual([]);
  });

  it("treats transient Supabase 502 errors during per-write list lookup as resets", async () => {
    const heartbeat = "https://uptime.betterstack.com/api/v1/heartbeat/watch";
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_WATCH", heartbeat);
    vi.stubEnv("MDBLIST_CLIENT_ID", "mdblist-app");
    seedConnection("sl_watcher", "mdblist");
    rpcHandlers.set("watch_cron_preflight", () => allLanesDue());
    rpcHandlers.set("take_simkl_slots", () => ({ data: [], error: null }));
    claimEpisodes("mdblist", 0, true);
    const rest = new URL("/rest/v1/", process.env.SUPABASE_URL).href;
    server.use(
      http.get(
        `${rest}lists`,
        () => new HttpResponse("Bad Gateway", { status: 502 }),
      ),
    );

    const report = await runWatchCron();

    expect(report.writes).toMatchObject({ sent: 0, failed: 0, resets: 6 });
    expect(heartbeats).toEqual([]);
  });
});

const RESET =
  "TypeError: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

function claimEpisodes(provider: string, attempts: number, separate = false) {
  let claimed = false;
  rpcHandlers.set("claim_watch_writes", (args) => {
    const simkl = provider === "simkl";
    if (claimed || args.p_provider !== "simkl" || args.p_exclude === simkl)
      return { data: [], error: null };
    claimed = true;
    const rows = Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      kind: "watched",
      account_id: "sl_watcher",
      provider,
      imdb_id: "tt0944947",
      item_type: "series",
      season: 1,
      episode: index + 1,
      watched_at: `2026-11-25T02:37:0${separate ? index : 0}.000Z`,
      attempts,
      first_failed_at: attempts > 0 ? new Date().toISOString() : null,
      uncertain: false,
    }));
    for (const row of rows)
      db.getTable("watch_writes").push({
        ...row,
        lease_token: args.p_lease_token,
      });
    return { data: rows, error: null };
  });
  rpcHandlers.set("finish_watch_writes", () => ({ data: null, error: null }));
}
