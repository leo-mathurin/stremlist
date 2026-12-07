import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  db,
  postgrestRequests,
  resetRpc,
} from "../../../test/helpers/mock-supabase";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import type { StatusRow } from "../list-alarm";
import { ALARM_ACTIVE_MS, listAlarms, readListAlarms } from "../list-alarm";

useMswServer();

function seedStatuses(entries: (StatusRow & { list_id: string })[]) {
  const table = db.getTable("list_sync_status");
  for (const row of entries) table.push({ ...row });
}

beforeEach(() => {
  db.reset();
  resetRpc();
});

describe("readListAlarms two-step prefilter", () => {
  it("skips step 2 completely when no provider has a group that can reach threshold", async () => {
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    const recent = new Date(now - 60_000).toISOString();
    seedStatuses([
      {
        list_id: "l-1",
        provider: "imdb",
        source_ref: "ur10000001",
        failure_reason: "unavailable",
        last_attempt_at: recent,
      },
      {
        list_id: "l-2",
        provider: "letterboxd",
        source_ref: "users/exotic33/films",
        failure_reason: "unavailable",
        last_attempt_at: recent,
      },
      {
        list_id: "l-3",
        provider: "letterboxd",
        source_ref: "users/exotic33/films",
        failure_reason: "unavailable",
        last_attempt_at: new Date(now - 30_000).toISOString(),
      },
      {
        list_id: "l-4",
        provider: "trakt",
        source_ref: "me/watchlist",
        failure_reason: "needs_connection",
        last_attempt_at: recent,
      },
      {
        list_id: "l-5",
        provider: "trakt",
        source_ref: "me/watchlist",
        failure_reason: "needs_connection",
        last_attempt_at: recent,
      },
      ...Array.from({ length: 50 }, (_, i) => ({
        list_id: `ok-${i}`,
        provider: "imdb",
        source_ref: `ur2000${i}`,
        failure_reason: null,
        last_attempt_at: recent,
      })),
    ]);

    postgrestRequests.length = 0;
    const result = await readListAlarms(now);
    expect(result).toEqual({ alarms: [] });
    expect(postgrestRequests).toHaveLength(1);
    expect(postgrestRequests[0].query).toContain(
      "failure_reason=eq.unavailable",
    );
  });

  it("matches listAlarms on the full active set for mixed data (public dedupe superseding failure, connection rows, threshold edges)", async () => {
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    const older = new Date(now - 120_000).toISOString();
    const newer = new Date(now - 30_000).toISOString();
    const expired = new Date(now - ALARM_ACTIVE_MS - 60_000).toISOString();

    const allRows: (StatusRow & { list_id: string })[] = [
      {
        list_id: "lb-1",
        provider: "letterboxd",
        source_ref: "users/alice/diary",
        failure_reason: "unavailable",
        last_attempt_at: older,
      },
      {
        list_id: "lb-2",
        provider: "letterboxd",
        source_ref: "users/alice/diary",
        failure_reason: null,
        last_attempt_at: newer,
      },
      {
        list_id: "lb-3",
        provider: "letterboxd",
        source_ref: "users/bob/diary",
        failure_reason: "unavailable",
        last_attempt_at: newer,
      },
      {
        list_id: "tk-1",
        provider: "trakt",
        source_ref: "me/history",
        failure_reason: "unavailable",
        last_attempt_at: newer,
      },
      {
        list_id: "tk-2",
        provider: "trakt",
        source_ref: "me/history",
        failure_reason: "unavailable",
        last_attempt_at: newer,
      },
      {
        list_id: "tk-3",
        provider: "trakt",
        source_ref: "me/history",
        failure_reason: null,
        last_attempt_at: newer,
      },
      {
        list_id: "tk-4",
        provider: "trakt",
        source_ref: "me/history",
        failure_reason: null,
        last_attempt_at: newer,
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        list_id: `sk-${i}`,
        provider: "simkl",
        source_ref: "me/plantowatch",
        failure_reason: i < 2 ? "unavailable" : null,
        last_attempt_at: newer,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        list_id: `im-${i}`,
        provider: "imdb",
        source_ref: `ur300000${i}`,
        failure_reason: i < 3 ? "unavailable" : null,
        last_attempt_at: newer,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        list_id: `jw-${i}`,
        provider: "justwatch",
        source_ref: `users/u${i}/watchlist`,
        failure_reason: null,
        last_attempt_at: newer,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        list_id: `md-${i}`,
        provider: "mdblist",
        source_ref: "me/watchlist",
        failure_reason: "unavailable",
        last_attempt_at: expired,
      })),
    ];
    seedStatuses(allRows);

    const activeFullSet = allRows
      .filter(
        (row) =>
          row.last_attempt_at >= new Date(now - ALARM_ACTIVE_MS).toISOString(),
      )
      .sort(
        (a, b) =>
          a.list_id.localeCompare(b.list_id) ||
          a.provider.localeCompare(b.provider) ||
          a.source_ref.localeCompare(b.source_ref),
      );
    const expected = listAlarms(activeFullSet);

    postgrestRequests.length = 0;
    const actual = await readListAlarms(now);
    expect(actual).toEqual({ alarms: expected });
    expect(expected).toEqual([
      { type: "imdb:ur/watchlist", provider: "imdb", failing: 3, total: 10 },
      { type: "trakt:me/history", provider: "trakt", failing: 2, total: 4 },
    ]);

    expect(postgrestRequests).toHaveLength(2);
    expect(postgrestRequests[1].query).not.toContain("justwatch");
    expect(postgrestRequests[1].query).not.toContain("mdblist");
  });
});
