import type { ProviderId } from "@stremlist/shared/providers";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { db } from "../../../test/helpers/mock-supabase";
import { http, HttpResponse } from "msw";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { ALARM_ACTIVE_MS, listAlarms, readListAlarms } from "../list-alarm";
import { claimListChecks, heartbeatPings, runListChecks } from "../list-checks";

const server = useMswServer();

function rows(
  ref: (index: number) => string,
  reasons: (string | null)[],
  provider = "letterboxd",
  account: (index: number) => string = (index) => `acc-${index}`,
) {
  return reasons.map((failure_reason, index) => ({
    provider,
    source_ref: ref(index),
    failure_reason,
    last_attempt_at: new Date(Date.UTC(2026, 10, 24, 16, index)).toISOString(),
    account_id: account(index),
  }));
}
const diary = (index: number) => `users/user${index}/diary`;
const watchlist = (index: number) => `users/user${index}/watchlist`;

describe("listAlarms", () => {
  it("alarms when 3 Source lists of one list type fail as unavailable", () => {
    expect(
      listAlarms(
        rows(diary, [
          "unavailable",
          "unavailable",
          "unavailable",
          ...Array<null>(20).fill(null),
        ]),
      ),
    ).toEqual([
      {
        type: "letterboxd:users/{user}/diary",
        provider: "letterboxd",
        failing: 3,
        total: 23,
      },
    ]);
  });

  it("alarms for 2 failures only when they are at least half of the type", () => {
    expect(
      listAlarms(rows(diary, ["unavailable", "unavailable", null, null])),
    ).toHaveLength(1);
    expect(
      listAlarms(rows(diary, ["unavailable", "unavailable", null, null, null])),
    ).toEqual([]);
  });

  it("never alarms for one failure, or for the user's own problems", () => {
    expect(listAlarms(rows(diary, ["unavailable"]))).toEqual([]);
    expect(
      listAlarms(
        rows(diary, [
          "private",
          "not_found",
          "needs_connection",
          "disabled",
          "coming_soon",
          "premium_only",
        ]),
      ),
    ).toEqual([]);
  });

  it("counts a public Source list in several Lists once with its last refresh, a Connection read for each List", () => {
    const films = (index: number) =>
      index < 2 ? "users/exotic33/films" : `users/user${index}/films`;
    expect(
      listAlarms(rows(films, ["unavailable", "unavailable", null, null])),
    ).toEqual([]);
    const recovered = (index: number) =>
      index < 3 ? "users/exotic33/films" : "users/chi17f/films";
    expect(
      listAlarms(rows(recovered, ["unavailable", null, null, "unavailable"])),
    ).toEqual([]);
    expect(
      listAlarms(
        rows(
          () => "me/history",
          ["unavailable", "unavailable", "unavailable"],
          "trakt",
        ),
      ),
    ).toMatchObject([{ type: "trakt:me/history", failing: 3, total: 3 }]);
  });

  it("counts each list type on its own", () => {
    const alarms = listAlarms([
      ...rows(diary, ["unavailable", "unavailable"]),
      ...rows(watchlist, ["unavailable", null, null, null, null]),
    ]);
    expect(alarms.map((alarm) => alarm.type)).toEqual([
      "letterboxd:users/{user}/diary",
    ]);
  });

  it("never alarms when all failures belong to one Account", () => {
    const share = (index: number) => `share/v1:token-${index}`;
    const account = (index: number) =>
      index < 3 ? "acc-same" : `acc-ok-${index % 3}`;
    expect(
      listAlarms(
        rows(
          share,
          [
            "unavailable",
            "unavailable",
            "unavailable",
            null,
            null,
            null,
            null,
            null,
            null,
          ],
          "letterboxd",
          account,
        ),
      ),
    ).toEqual([]);
  });

  it("requires at least 3 failing Accounts, or 2 that are at least half of active Accounts", () => {
    const share = (index: number) => `share/v1:token-${index}`;
    expect(
      listAlarms(
        rows(
          share,
          ["unavailable", "unavailable", "unavailable", null, null],
          "letterboxd",
          (index) => ["acc-a", "acc-a", "acc-b", "acc-c", "acc-d"][index],
        ),
      ),
    ).toEqual([
      {
        type: "letterboxd:share/{token}",
        provider: "letterboxd",
        failing: 3,
        total: 5,
      },
    ]);

    expect(
      listAlarms(
        rows(
          share,
          ["unavailable", "unavailable", "unavailable", null, null, null, null],
          "letterboxd",
          (index) =>
            ["acc-a", "acc-a", "acc-b", "acc-c", "acc-d", "acc-e", "acc-f"][
              index
            ],
        ),
      ),
    ).toEqual([]);

    expect(
      listAlarms(
        rows(
          share,
          ["unavailable", "unavailable", "unavailable", null, null, null],
          "letterboxd",
          (index) => `acc-${index}`,
        ),
      ),
    ).toEqual([
      {
        type: "letterboxd:share/{token}",
        provider: "letterboxd",
        failing: 3,
        total: 6,
      },
    ]);
  });

  it("counts all active Accounts sharing a healthy public Source list in the denominator", () => {
    const publicList = (index: number) =>
      index < 2 ? `users/u${index}/films` : "users/popular/films";
    expect(
      listAlarms(
        rows(
          publicList,
          ["unavailable", "unavailable", null, null, null, null],
          "letterboxd",
          (index) => `acc-${index}`,
        ),
      ),
    ).toEqual([]);
  });
});

describe("readListAlarms", () => {
  beforeEach(() => db.reset());

  it("reads every page of sync statuses, and only Source lists refreshed recently", async () => {
    const now = Date.now();
    const lists = db.getTable("lists");
    const table = db.getTable("list_sync_status");
    for (let index = 0; index < 2503; index++) {
      const listId = `list-${String(index).padStart(5, "0")}`;
      lists.push({ id: listId, account_id: `acc-${index}` });
      table.push({
        list_id: listId,
        provider: "imdb",
        source_ref: `ur${10_000_000 + index}`,
        failure_reason: index >= 2500 ? "unavailable" : null,
        last_attempt_at: new Date(now - 60_000).toISOString(),
      });
    }
    for (let index = 0; index < 3; index++) {
      const listId = `old-${index}`;
      lists.push({ id: listId, account_id: `acc-old-${index}` });
      table.push({
        list_id: listId,
        provider: "imdb",
        source_ref: `ls${100_000_000 + index}`,
        failure_reason: "unavailable",
        last_attempt_at: new Date(now - ALARM_ACTIVE_MS - 60_000).toISOString(),
      });
    }

    expect(await readListAlarms(now)).toEqual({
      alarms: [
        {
          type: "imdb:ur/watchlist",
          provider: "imdb",
          failing: 3,
          total: 2503,
        },
      ],
    });
  });
});

describe("heartbeatPings", () => {
  const report = (
    provider: ProviderId,
    failures: string[] = [],
    checked = true,
  ) => ({ provider, checked, failures });

  it("sends one ping per URL, which fails when one Provider on it fails", () => {
    const shared = "https://beat.example/apps";
    const urls: Partial<Record<ProviderId, string>> = {
      trakt: shared,
      simkl: shared,
      mdblist: shared,
      imdb: "https://beat.example/imdb",
    };
    expect(
      heartbeatPings(
        [
          report("imdb"),
          report("trakt"),
          report("simkl", ["simkl:me/history (me/history): 0 entries"]),
          report("mdblist", ["mdblist probe: 503"]),
        ],
        (provider) => urls[provider],
      ),
    ).toEqual([
      { url: "https://beat.example/imdb", failures: [] },
      {
        url: shared,
        failures: [
          "simkl:me/history (me/history): 0 entries",
          "mdblist probe: 503",
        ],
      },
    ]);
  });

  it("sends no success ping to a URL where one Provider lost every read to a reset", () => {
    const shared = () => "https://beat.example/apps";
    expect(
      heartbeatPings(
        [
          { provider: "trakt", checked: true, failures: [] },
          {
            provider: "simkl",
            checked: false,
            failures: [],
            lostToResets: true,
          },
        ],
        shared,
      ),
    ).toEqual([]);
    expect(
      heartbeatPings(
        [
          { provider: "trakt", checked: true, failures: ["trakt probe: 500"] },
          {
            provider: "simkl",
            checked: false,
            failures: [],
            lostToResets: true,
          },
        ],
        shared,
      ),
    ).toEqual([
      { url: "https://beat.example/apps", failures: ["trakt probe: 500"] },
    ]);
  });

  it("sends no ping to a URL whose Providers nothing checked, unless the alarm failed one", () => {
    const urlOf = (provider: ProviderId) =>
      provider === "justwatch" ? "https://beat.example/jw" : undefined;
    expect(
      heartbeatPings([report("justwatch", [], false), report("imdb")], urlOf),
    ).toEqual([]);
    expect(
      heartbeatPings(
        [report("justwatch", ["justwatch:{list}: 3 of 4 Lists fail"], false)],
        urlOf,
      ),
    ).toEqual([
      {
        url: "https://beat.example/jw",
        failures: ["justwatch:{list}: 3 of 4 Lists fail"],
      },
    ]);
  });
});

describe("runListChecks", () => {
  const BEAT = "https://beat.example/senscritique";
  const reset =
    "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
  let beats: string[];

  beforeEach(() => {
    db.reset();
    beats = [];
    vi.stubEnv("BETTERSTACK_HEARTBEAT_URL_SENSCRITIQUE", BEAT);
    server.use(
      http.all("https://beat.example/*", ({ request }) => {
        beats.push(`${request.method} ${request.url}`);
        return new HttpResponse(null, { status: 200 });
      }),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it("sends no ping for a probe that only lost its connection to a reset", async () => {
    const probes = [
      { provider: "senscritique" as const, ok: false as const, error: reset },
    ];

    await runListChecks(probes, () => Promise.resolve([]));
    expect(beats).toEqual([]);

    await runListChecks(probes, () =>
      Promise.resolve([
        {
          type: "senscritique:lists/{id}",
          provider: "senscritique" as const,
          status: "ok" as const,
          ref: "lists/1",
          entries: 10,
          min: 1,
        },
      ]),
    );
    expect(beats).toEqual([`GET ${BEAT}`]);
  });

  it("fails the heartbeat for a canary timeout only when the previous read failed too", async () => {
    await claimListChecks();
    const probes = [] as const;
    const timedOut = () =>
      Promise.resolve([
        {
          type: "senscritique:lists/{id}",
          provider: "senscritique" as const,
          status: "failed" as const,
          ref: "lists/1",
          min: 1,
          error: "The operation timed out.",
          transient: true,
        },
      ]);

    const first = await runListChecks(probes, timedOut);
    expect(first.canaries).toMatchObject([{ status: "failed", pending: true }]);
    expect(beats).toEqual([`GET ${BEAT}`]);

    await runListChecks(probes, timedOut);
    expect(beats).toEqual([`GET ${BEAT}`, `POST ${BEAT}/fail`]);
  });

  it("does not count a saved connection reset as the first failed read", async () => {
    await claimListChecks();
    const probes = [{ provider: "senscritique" as const, ok: true as const }];
    const failing = (error: string) => () =>
      Promise.resolve([
        {
          type: "senscritique:lists/{id}",
          provider: "senscritique" as const,
          status: "failed" as const,
          ref: "lists/1",
          min: 1,
          error,
          transient: true,
        },
      ]);

    await runListChecks(probes, failing(reset));
    await runListChecks(probes, failing("The operation timed out."));

    expect(beats).toEqual([`GET ${BEAT}`, `GET ${BEAT}`]);
  });
});
