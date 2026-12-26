import { describe, expect, it } from "vite-plus/test";
import {
  seedAccount,
  seedConnection,
} from "../../../test/helpers/account.fixture";
import { db, postgrestRequests } from "../../../test/helpers/mock-supabase";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { getWatchTracking } from "../tracking";

useMswServer();

const NOW = "2026-12-25T00:00:00.000Z";

function seedDestination(accountId: string, provider: "trakt" | "simkl") {
  seedConnection(accountId, provider);
  db.insert("watch_destinations", {
    account_id: accountId,
    provider,
    watched_enabled: true,
    watchlist_enabled: provider === "simkl",
    last_kind: "watched",
    last_title: { imdbId: "tt0111161", type: "movie" },
    last_success_at: NOW,
    last_error: null,
    last_error_at: null,
    last_error_title: null,
  });
}

function seedTracked() {
  const { id } = seedAccount();
  db.insert("stremio_connections", { account_id: id, auth_key: "sealed" });
  db.insert("watch_tracking", {
    account_id: id,
    stremio_trakt: true,
    consented_at: NOW,
  });
  seedDestination(id, "trakt");
  seedDestination(id, "simkl");
  return id;
}

describe("getWatchTracking", () => {
  it("reads the whole status in one request", async () => {
    const accountId = seedTracked();
    const other = seedTracked();
    for (const [account_id, provider] of [
      [accountId, "simkl"],
      [accountId, "simkl"],
      [other, "trakt"],
    ]) {
      db.insert("watch_writes", { account_id, provider });
    }

    const status = await getWatchTracking(accountId);

    expect(postgrestRequests).toHaveLength(1);
    expect(postgrestRequests[0].query).not.toMatch(/auth_key|token|\*/);
    expect(status).toMatchObject({
      consented: true,
      stremioLinked: true,
      stremioTrakt: true,
    });
    const shared = {
      enabled: true,
      lastKind: "watched",
      lastTitle: { imdbId: "tt0111161", type: "movie" },
      lastSuccessAt: NOW,
      lastError: null,
      lastErrorAt: null,
      lastErrorTitle: null,
    };
    expect(status.destinations).toEqual([
      {
        ...shared,
        provider: "trakt",
        watchlistEnabled: false,
        paused: true,
        pending: 0,
      },
      {
        ...shared,
        provider: "simkl",
        watchlistEnabled: true,
        paused: false,
        pending: 2,
      },
    ]);
  });

  it("shows a Connection of an Account that is not tracked as off", async () => {
    const { id } = seedAccount();
    seedConnection(id, "trakt");

    expect(await getWatchTracking(id)).toMatchObject({
      consented: false,
      stremioLinked: false,
      stremioTrakt: false,
      destinations: [{ provider: "trakt", enabled: false, pending: 0 }],
    });
  });

  it("fails when Connections cannot be read, instead of showing none", async () => {
    const accountId = seedTracked();
    db.unavailableTables.add("connections");
    try {
      await expect(getWatchTracking(accountId)).rejects.toMatchObject({
        message: "connections is unavailable",
      });
    } finally {
      db.unavailableTables.clear();
    }
  });
});
