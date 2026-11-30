import { CONNECTION_SOURCES } from "@stremlist/shared/providers";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  bingersId,
  FakeBingers,
  useBingersApp,
} from "../../test/helpers/bingers.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { bingersProvider } from "../bingers";
import type { ConnectionAccess } from "../types";

const server = useMswServer();
const bingers = new FakeBingers();

const STATUSES = [
  ["movie", "to_watch"],
  ["movie", "watched"],
  ["movie", "upcoming"],
  ["show", "not_started"],
  ["show", "watch_next"],
  ["show", "collecting_dust"],
  ["show", "caught_up"],
  ["show", "completed"],
  ["show", "watch_later"],
  ["show", "stopped"],
  ["show", "upcoming"],
] as const;

let nextId = 1;

function seedUser(size: number, lists: number[] = [], charts = false) {
  const ids: string[] = [];
  for (let n = 0; n < size; n++) {
    const [kind, status] = STATUSES[n % STATUSES.length];
    const id = bingersId(nextId++);
    ids.push(id);
    bingers.follow(
      {
        id,
        kind,
        title: `Title ${id}`,
        year: 1990 + (n % 35),
        imdb: `tt${String(10_000_000 + nextId)}`,
      },
      {
        status,
        followed_at: new Date(Date.UTC(2025, 0, 1, 0, n)).toISOString(),
        last_watched_at:
          status === "to_watch" || status === "not_started"
            ? null
            : new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
        furthest:
          kind === "show" && status !== "not_started"
            ? { season: 1, number: 1 }
            : null,
        ...(n % 40 === 0 ? { favorite: true as const } : {}),
      },
    );
  }
  bingers.favorites = ids.filter((_, n) => n % 40 === 0);
  const listIds = lists.map((count) => {
    const id = bingersId(nextId++);
    bingers.lists.set(id, {
      name: `List ${id}`,
      items: ids.slice(0, count),
    });
    return id;
  });
  if (charts) {
    for (const list of ["trending", "popular", "anticipated"]) {
      for (const kind of ["movie", "show"]) {
        bingers.charts.set(
          `${list}/${kind}`,
          ids
            .filter((id) => bingers.titles.get(id)?.kind === kind)
            .slice(0, 100),
        );
      }
    }
  }
  return listIds;
}

function connection(user: string) {
  const access: ConnectionAccess = {
    accountId: `sl_${user.padEnd(22, "0")}`,
    provider: "bingers",
    username: user,
    authorization: randomUUID(),
    getAccessToken: () => Promise.resolve(`token-${user}`),
    reportRefused: () => Promise.resolve(),
    reportWorking: () => Promise.resolve(),
  };
  return access;
}

const STATIC_REFS = (CONNECTION_SOURCES.bingers ?? []).map((s) => s.ref);

async function refreshAll(access: ConnectionAccess, refs: string[]) {
  const started = Date.now();
  const token = await access.getAccessToken();
  const sentBy = () =>
    bingers.requests.filter((request) => request.token === token).length;
  const before = sentBy();
  const [snapshots, membership] = await Promise.all([
    Promise.all(
      refs.map((ref) =>
        bingersProvider.fetchSource(ref, { connection: access }),
      ),
    ),
    bingersProvider.actions?.getMembership(access),
  ]);
  return {
    snapshots,
    membership,
    requests: sentBy() - before,
    seconds: (Date.now() - started) / 1000,
  };
}

const report: Record<string, unknown>[] = [];

beforeEach(() => {
  bingers.reset();
  bingers.rateLimit = { perMinute: 60, perHour: 1000 };
  server.use(bingers.handler);
  useBingersApp();
});

describe("Bingers under load", () => {
  it("refreshes all 17 Source lists of a 2,000-Title user at once, twice", async () => {
    const lists = seedUser(2000, [300, 300, 300], true);
    const refs = [...STATIC_REFS, ...lists.map((id) => `me/lists/${id}`)];
    const first = await refreshAll(connection("alice"), refs);
    const second = await refreshAll(connection("alice"), refs);

    expect(bingers.throttled).toBe(0);
    for (const snapshot of first.snapshots)
      expect(snapshot.complete).toBe(true);
    const library = first.snapshots[STATIC_REFS.indexOf("me/library")];
    expect(library.entries).toHaveLength(2000);
    expect(library.entries.every((entry) => entry.imdbId)).toBe(true);
    expect(first.membership?.watchlist.length).toBeGreaterThan(0);
    expect(bingers.requestsOf("/library")).toHaveLength(40);
    expect(second.requests).toBeLessThan(first.requests);
    report.push(
      {
        scenario: "2,000 Titles, 17 lists, first refresh",
        requests: first.requests,
        seconds: first.seconds,
      },
      {
        scenario: "2,000 Titles, 17 lists, next refresh",
        requests: second.requests,
        seconds: second.seconds,
      },
    );
  });

  it("serves 40 users of 500 Titles at the same time", async () => {
    const users = Array.from({ length: 40 }, (_, n) => `user${n}`);
    seedUser(500);
    const started = Date.now();
    const results = await Promise.all(
      users.map((user) =>
        refreshAll(connection(user), STATIC_REFS.slice(0, 11)),
      ),
    );
    expect(bingers.throttled).toBe(0);
    for (const result of results) {
      expect(result.snapshots.every((snapshot) => snapshot.complete)).toBe(
        true,
      );
    }
    report.push({
      scenario: "40 users x 500 Titles, 11 lists each",
      requests: results.reduce((sum, r) => sum + r.requests, 0),
      seconds: (Date.now() - started) / 1000,
      maxInFlight: bingers.maxInFlight,
    });
  });

  it("reads a 6,000-Title library within the quota", async () => {
    seedUser(6000);
    const result = await refreshAll(connection("bob"), ["me/library"]);
    expect(bingers.throttled).toBe(0);
    expect(result.snapshots[0].complete).toBe(true);
    expect(result.snapshots[0].entries).toHaveLength(6000);
    report.push({
      scenario: "6,000 Titles, library only, cold",
      requests: result.requests,
      seconds: result.seconds,
    });
    console.table(report);
  });
});
