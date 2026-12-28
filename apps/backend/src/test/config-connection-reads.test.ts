import { randomUUID } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";
import app from "../index.js";
import {
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "./helpers/account.fixture.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import { cinemetaWithoutTitles, FakeImdb } from "./helpers/imdb.test-utils.js";
import { readJson } from "./helpers/json.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import {
  callRpc,
  db,
  postgrestRequests,
  resetRpc,
  rpcHandlers,
} from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { resetR2 } from "./helpers/r2.test-utils.js";
import { FakeTrakt, useTraktApp } from "./helpers/trakt.test-utils.js";

const server = useMswServer();
const background = useBackgroundTasks();
const trakt = new FakeTrakt();
const imdb = new FakeImdb();

const TITLE = movie("tt0000001", { genres: ["Drama"] });
const TRAKT_REFS = [
  "me/watchlist",
  "me/history",
  "me/favorites",
  "me/collection",
];
const LONG_AGO = "2026-10-06T12:00:00.000Z";

const shownBody = z
  .object({
    lists: z.array(
      z.object({ id: z.string(), availableGenres: z.array(z.string()) }),
    ),
    connections: z.array(z.unknown()).optional(),
    newTitles: z.unknown(),
  })
  .loose();
const configSummary = z.object({ summary: z.unknown() }).loose();

type ListRow = ReturnType<typeof seedList>;

function seedCached(
  accountId: string,
  provider: "imdb" | "trakt" | "plex",
  sourceRef: string,
  position = 0,
) {
  const list = seedList(accountId, {
    provider,
    source_ref: sourceRef,
    position,
  });
  cache.seed(list.id, [TITLE], new Date(), { provider, sourceRef });
  return list;
}

function seedPrivateAccount() {
  const account = seedAccount({ last_fetched_at: LONG_AGO });
  seedConnection(account.id, "trakt");
  const lists = TRAKT_REFS.map((ref, index) =>
    seedCached(account.id, "trakt", ref, index),
  );
  return { account, lists };
}

function seedPublicAccount() {
  const account = seedAccount({ last_fetched_at: LONG_AGO });
  const lists = ["ur11111111", "ur22222222"].map((ref, index) =>
    seedCached(account.id, "imdb", ref, index),
  );
  return { account, lists };
}

function load(key: string) {
  return app.request(`/${key}/config`);
}

function save(key: string, lists: ListRow[]) {
  return app.request(`/${key}/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      lists: lists.map((list) => ({
        id: list.id,
        provider: list.provider,
        sourceRef: list.source_ref,
        sortOption: list.sort_option,
      })),
    }),
  });
}

function refresh(key: string) {
  return app.request(`/${key}/refresh`, { method: "POST" });
}

function connectionReads() {
  return postgrestRequests.filter(
    (request) => request.method === "GET" && request.table === "connections",
  );
}

async function genresOf(res: Response) {
  expect(res.status).toBe(200);
  const body = await readJson(res, shownBody);
  return body.lists.map((list) => list.availableGenres);
}

beforeEach(() => {
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  trakt.reset();
  imdb.reset();
  useTraktApp();
  imdb.titles.set(TITLE.id, TITLE);
  for (const path of [
    "/users/me/watchlist",
    "/users/me/watched/movies",
    "/users/me/watched/shows",
    "/users/me/favorites",
    "/sync/collection/movies",
    "/sync/collection/shows",
  ]) {
    trakt.serve(path, path.endsWith("shows") ? [] : [TITLE]);
  }
  server.use(trakt.handler, imdb.handler, cinemetaWithoutTitles);
  vi.spyOn(console, "log");
  vi.spyOn(console, "error");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Connection reads of the configure page", () => {
  it("reads the Connections once to open the page, however many private Lists it shows", async () => {
    const { account } = seedPrivateAccount();
    postgrestRequests.length = 0;

    const res = await load(account.id);

    expect(await genresOf(res)).toEqual(TRAKT_REFS.map(() => ["Drama"]));
    expect(connectionReads()).toHaveLength(1);
  });

  it("reads the Connections once before and once after a save", async () => {
    const { account, lists } = seedPrivateAccount();
    postgrestRequests.length = 0;

    const res = await save(account.id, lists);

    expect(await genresOf(res)).toEqual(TRAKT_REFS.map(() => ["Drama"]));
    expect(connectionReads()).toHaveLength(2);
    await background.settle();
  });

  it("reads the Connections once for the page after a refresh", async () => {
    const { account } = seedPrivateAccount();
    postgrestRequests.length = 0;

    const res = await refresh(account.id);

    expect(res.status).toBe(200);
    const marked = postgrestRequests.findIndex(
      ({ method, table }) => method === "PATCH" && table === "accounts",
    );
    expect(marked).toBeGreaterThan(0);
    expect(
      postgrestRequests
        .slice(marked - 1)
        .filter(({ table }) => table === "connections"),
    ).toHaveLength(1);
  });

  it("sends no more requests than before for a public Account", async () => {
    const { account, lists } = seedPublicAccount();

    postgrestRequests.length = 0;
    await load(account.id);
    expect(connectionReads()).toHaveLength(1);

    postgrestRequests.length = 0;
    await save(account.id, lists);
    expect(connectionReads()).toHaveLength(1);
    await background.settle();

    postgrestRequests.length = 0;
    await refresh(account.id);
    expect(connectionReads()).toHaveLength(1);
  });

  it("does not read the Connections again after a save that no Connection concerns", async () => {
    const { account, lists } = seedPublicAccount();
    seedConnection(account.id, "trakt");
    postgrestRequests.length = 0;

    await save(account.id, lists);

    expect(connectionReads()).toHaveLength(1);
    await background.settle();
  });

  it("still shows a Legacy alias the genres of a public List cached through a Connection", async () => {
    const account = seedLegacyAccount("ur12345678");
    seedConnection(account.id, "trakt");
    seedCached(account.id, "trakt", "users/leo/lists/horror");

    expect(await genresOf(await load("ur12345678"))).toEqual([["Drama"]]);
  });
});

describe("what the configure page shows of a Connection", () => {
  it("never sends the authorization to the browser", async () => {
    const { account, lists } = seedPrivateAccount();
    const version = z
      .string()
      .parse(db.getTable("connections")[0].authorization_version);
    const connection = {
      provider: "trakt",
      username: "leo",
      connectedAt: expect.any(String) as unknown,
      needsRenewalSince: null,
    };

    const answers = [
      await load(account.id),
      await app.request(`/${account.id}/sync-status`),
      await save(account.id, lists),
      await refresh(account.id),
    ];
    const texts = await Promise.all(answers.map((res) => res.text()));

    for (const [index, text] of texts.entries()) {
      expect(answers[index].status).toBe(200);
      expect(text).not.toContain(version);
      expect(text).not.toMatch(/authorization/i);
    }
    for (const index of [0, 1, 3]) {
      expect(JSON.parse(texts[index])).toMatchObject({
        connections: [connection],
      });
      const { connections } = z
        .object({ connections: z.array(z.record(z.string(), z.unknown())) })
        .parse(JSON.parse(texts[index]));
      expect(Object.keys(connections[0]).sort()).toEqual(
        Object.keys(connection).sort(),
      );
    }
    await background.settle();
  });

  it("hides private genres and gives no summary when the read fails", async () => {
    const { account } = seedPrivateAccount();
    const chart = seedCached(account.id, "imdb", "ur11111111", 9);
    db.tableErrors.set("connections", "ECONNRESET");

    const res = await load(account.id);
    const body = await readJson(res, shownBody);

    expect(body.connections).toEqual([]);
    expect(configSummary.parse(body.newTitles).summary).toBeNull();
    for (const list of body.lists) {
      expect(list.availableGenres).toEqual(
        list.id === chart.id ? ["Drama"] : [],
      );
    }
  });

  it("keeps the summary of a public Account when the read fails", async () => {
    const { account } = seedPublicAccount();
    db.tableErrors.set("connections", "ECONNRESET");

    const body = await readJson(await load(account.id), shownBody);

    expect(body.connections).toEqual([]);
    expect(configSummary.parse(body.newTitles).summary).toMatchObject({
      waitingLists: 2,
    });
  });

  it.each(["delete", "rotate"] as const)(
    "hides private genres on the next load after a Connection %s",
    async (change) => {
      const { account } = seedPrivateAccount();
      expect(await genresOf(await load(account.id))).toContainEqual(["Drama"]);

      if (change === "delete") db.getTable("connections").splice(0);
      else db.getTable("connections")[0].authorization_version = randomUUID();

      expect(await genresOf(await load(account.id))).toEqual(
        TRAKT_REFS.map(() => []),
      );
    },
  );

  it("refuses a save when the Connections cannot be read, and keeps the Action Providers", async () => {
    const account = seedAccount({
      actions_enabled: true,
      action_providers: ["trakt"],
    });
    seedConnection(account.id, "trakt");
    const list = seedCached(account.id, "trakt", "me/watchlist");
    db.tableErrors.set("connections", "ECONNRESET");

    const res = await app.request(`/${account.id}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lists: [
          {
            id: list.id,
            provider: "trakt",
            sourceRef: "me/watchlist",
            sortOption: list.sort_option,
          },
        ],
        actions: { enabled: true, providers: ["trakt"] },
      }),
    });

    expect(res.status).toBe(500);
    expect(db.getTable("accounts")[0]).toMatchObject({
      action_providers: ["trakt"],
    });
  });

  it("hides private genres after a save during which the Connection rotated", async () => {
    const { account, lists } = seedPrivateAccount();
    rpcHandlers.set("replace_account_config", (args) => {
      rpcHandlers.delete("replace_account_config");
      db.getTable("connections")[0].authorization_version = randomUUID();
      return callRpc("replace_account_config", args);
    });

    expect(await genresOf(await save(account.id, lists))).toEqual(
      TRAKT_REFS.map(() => []),
    );
    await background.settle();
  });

  it("keeps a Plex List hidden while its access is denied", async () => {
    const account = seedAccount();
    seedConnection(account.id, "plex");
    const ref = "users/leo/lists/plex-1";
    const list = seedCached(account.id, "plex", ref);
    expect(await genresOf(await load(account.id))).toEqual([["Drama"]]);

    db.insert("list_sync_status", {
      list_id: list.id,
      provider: "plex",
      source_ref: ref,
      last_attempt_at: new Date().toISOString(),
      access_denied_at: new Date(Date.now() + 1000).toISOString(),
    });

    expect(await genresOf(await load(account.id))).toEqual([[]]);
  });
});
