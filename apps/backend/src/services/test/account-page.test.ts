import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";
import app from "../../index.js";
import { trackCatalogPublication } from "../sync-status.js";
import {
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "../../test/helpers/account.fixture.js";
import { readJson, syncSnapshotBody } from "../../test/helpers/json.js";
import { cache } from "../../test/helpers/list-cache.test-utils.js";
import {
  db,
  postgrestRequests,
  resetRpc,
} from "../../test/helpers/mock-supabase.js";
import { useMswServer } from "../../test/helpers/msw.test-utils.js";
import { resetR2 } from "../../test/helpers/r2.test-utils.js";

const server = useMswServer();

const ALIAS = "ur12345678";
const NOW = "2026-12-25T00:00:00.000Z";
const ROUTES = ["config", "sync-status"] as const;
const configBody = syncSnapshotBody
  .extend({
    access: z.string(),
    accountId: z.string().nullable(),
    lists: z.array(z.object({ id: z.string() }).loose()),
    stremio: z.object({ email: z.string().nullable() }).nullable(),
  })
  .loose();

function seedStatus(
  listId: string,
  provider: string,
  sourceRef: string,
  titleCount = 3,
) {
  db.insert("list_sync_status", {
    list_id: listId,
    provider,
    source_ref: sourceRef,
    last_attempt_at: NOW,
    last_success_at: NOW,
    title_count: titleCount,
  });
}

function seedQueued(listId: string, provider: string, sourceRef: string) {
  db.insert("list_read_queue", {
    list_id: listId,
    provider,
    source_ref: sourceRef,
    ready_at: new Date(Date.now() + 60_000).toISOString(),
  });
}

function seedLists(accountId: string) {
  const open = seedList(accountId, { source_ref: "ur11111111", position: 0 });
  const hidden = seedList(accountId, {
    provider: "trakt",
    source_ref: "me/watchlist",
    position: 1,
  });
  seedStatus(open.id, "imdb", "ur11111111");
  seedStatus(hidden.id, "trakt", "me/watchlist");
  seedQueued(open.id, "imdb", "ur11111111");
  seedQueued(hidden.id, "trakt", "me/watchlist");
  seedConnection(accountId, "trakt");
  db.insert("stremio_connections", {
    account_id: accountId,
    auth_key: "sealed-key",
    email: "member@example.test",
  });
  return { open, hidden };
}

function get(key: string, route: (typeof ROUTES)[number]) {
  return app.request(`/${key}/${route}`);
}

function whenAccountIsRead(then: () => void) {
  server.events.on("response:mocked", ({ request }) => {
    if (new URL(request.url).pathname.endsWith("/rest/v1/accounts")) then();
  });
}

beforeEach(() => {
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  vi.spyOn(console, "log");
  vi.spyOn(console, "error");
});

afterEach(() => {
  server.events.removeAllListeners();
  vi.restoreAllMocks();
});

describe.each(ROUTES)("GET /:accountKey/%s", (route) => {
  it("reads a private Account in one request, without its secrets", async () => {
    const { id } = seedAccount();
    seedLists(id);
    const version = z
      .string()
      .parse(db.getTable("connections")[0].authorization_version);

    const res = await get(id, route);
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(postgrestRequests).toHaveLength(1);
    expect(postgrestRequests[0].query).not.toMatch(/auth_key|_token/);
    expect(text).not.toContain(version);
    expect(text).not.toMatch(/authorization|sealed-key/i);
    expect(syncSnapshotBody.parse(JSON.parse(text)).connections).toEqual([
      expect.objectContaining({ provider: "trakt", username: "leo" }),
    ]);
  });

  it("reads an Account without Lists in one request", async () => {
    const { id } = seedAccount();

    const body = await readJson(await get(id, route), syncSnapshotBody);

    expect(postgrestRequests).toHaveLength(1);
    expect(body).toMatchObject({
      syncStatus: {},
      connections: [],
      readQueue: {},
    });
  });

  it("shows a Legacy alias only its public Lists, in one request that asks for no Connection", async () => {
    const { id } = seedLegacyAccount(ALIAS);
    const { open } = seedLists(id);

    const res = await get(ALIAS, route);
    const text = await res.text();
    const body = syncSnapshotBody.parse(JSON.parse(text));

    expect(postgrestRequests).toHaveLength(1);
    expect(postgrestRequests[0].query).not.toContain("connections");
    expect(Object.keys(body.syncStatus)).toEqual([open.id]);
    expect(Object.keys(body.readQueue ?? {})).toEqual([open.id]);
    expect(body.connections).toEqual([]);
    expect(text).not.toContain(id);
    expect(text).not.toContain("member@example.test");
  });

  it("does not find the private ID of an Account that has a Legacy alias", async () => {
    const { id } = seedLegacyAccount(ALIAS);
    seedLists(id);

    expect((await get(id, route)).status).toBe(404);
  });

  it.each([
    "accounts",
    "lists",
    "list_sync_status",
    "list_read_queue",
    "connections",
    "stremio_connections",
  ])("fails when %s cannot be read, instead of showing none", async (table) => {
    const { id } = seedAccount();
    seedLists(id);
    db.unavailableTables.add(table);

    expect((await get(id, route)).status).toBe(500);
    expect(postgrestRequests.length).toBeGreaterThan(0);
  });

  it("shows the status of a Catalog whose publication ends during the read", async () => {
    const { id } = seedAccount();
    const list = seedList(id, { source_ref: "ur11111111" });
    const publication = Promise.withResolvers<void>();
    trackCatalogPublication(list.id, publication.promise);
    whenAccountIsRead(() => {
      seedStatus(list.id, "imdb", "ur11111111", 7);
      publication.resolve();
    });

    const body = await readJson(await get(id, route), syncSnapshotBody);

    expect(body.syncStatus[list.id]).toEqual([
      expect.objectContaining({ titleCount: 7 }),
    ]);
    expect(postgrestRequests.map(({ table }) => table)).toEqual([
      "accounts",
      "list_sync_status",
    ]);
  });

  it("shows the status of a Catalog whose publication starts and ends during the read", async () => {
    const { id } = seedAccount();
    const list = seedList(id, { source_ref: "ur11111111" });
    seedStatus(list.id, "imdb", "ur11111111", 3);
    whenAccountIsRead(() => {
      db.getTable("list_sync_status")[0].title_count = 7;
      trackCatalogPublication(list.id, Promise.resolve());
    });

    const body = await readJson(await get(id, route), syncSnapshotBody);

    expect(body.syncStatus[list.id]).toEqual([
      expect.objectContaining({ titleCount: 7 }),
    ]);
  });

  it("waits for a publication that starts during the read", async () => {
    const { id } = seedAccount();
    const list = seedList(id, { source_ref: "ur11111111" });
    whenAccountIsRead(() => {
      trackCatalogPublication(
        list.id,
        new Promise((resolve) => {
          setTimeout(() => {
            seedStatus(list.id, "imdb", "ur11111111", 7);
            resolve();
          }, 50);
        }),
      );
    });

    const body = await readJson(await get(id, route), syncSnapshotBody);

    expect(body.syncStatus[list.id]).toEqual([
      expect.objectContaining({ titleCount: 7 }),
    ]);
  });

  it("fails when the statuses cannot be read again after a publication", async () => {
    const { id } = seedAccount();
    const list = seedList(id, { source_ref: "ur11111111" });
    const publication = Promise.withResolvers<void>();
    trackCatalogPublication(list.id, publication.promise);
    whenAccountIsRead(() => {
      db.unavailableTables.add("list_sync_status");
      publication.resolve();
    });

    expect((await get(id, route)).status).toBe(500);
  });

  it("gives each Source list of a merged List its own status", async () => {
    const { id } = seedAccount();
    const list = seedList(id, {
      source_ref: "ur11111111",
      merged_sources: [{ provider: "trakt", source_ref: "users/leo/lists/a" }],
    });
    seedStatus(list.id, "trakt", "users/leo/lists/a", 2);
    seedStatus(list.id, "imdb", "ur11111111", 1);

    const body = await readJson(await get(id, route), syncSnapshotBody);

    expect(body.syncStatus[list.id]).toEqual([
      expect.objectContaining({ provider: "imdb", titleCount: 1 }),
      expect.objectContaining({ provider: "trakt", titleCount: 2 }),
    ]);
  });
});

describe("GET /:accountKey/config", () => {
  it("returns the Lists by position, then by creation, and the Stremio link", async () => {
    const { id } = seedAccount();
    const [last, second, first] = (
      [
        ["ur11111111", 2, "2026-10-01T00:00:00.000Z"],
        ["ur22222222", 1, "2026-10-03T00:00:00.000Z"],
        ["ur33333333", 1, "2026-10-02T00:00:00.000Z"],
      ] as const
    ).map(([source_ref, position, created_at]) =>
      seedList(id, { source_ref, position, created_at }),
    );
    db.insert("stremio_connections", {
      account_id: id,
      auth_key: "sealed-key",
      email: "member@example.test",
    });

    const body = await readJson(await get(id, "config"), configBody);

    expect(body.lists.map((list) => list.id)).toEqual([
      first.id,
      second.id,
      last.id,
    ]);
    expect(body.stremio).toEqual({ email: "member@example.test" });
  });

  it("gives a Legacy alias neither the Account ID nor the Stremio link", async () => {
    seedLists(seedLegacyAccount(ALIAS).id);

    expect(
      await readJson(await get(ALIAS, "config"), configBody),
    ).toMatchObject({ access: "legacy", accountId: null, stremio: null });
  });

  it("checks cached private Lists against the Connection of the same read", async () => {
    const { id } = seedAccount();
    seedConnection(id, "trakt");
    const list = seedList(id, {
      provider: "trakt",
      source_ref: "me/watchlist",
    });
    cache.seed(
      list.id,
      [movie("tt0000001", { genres: ["Drama"] })],
      new Date(),
      {
        provider: "trakt",
        sourceRef: "me/watchlist",
      },
    );

    const body = await readJson(await get(id, "config"), configBody);

    expect(body.lists[0].availableGenres).toEqual(["Drama"]);
    expect(postgrestRequests).toHaveLength(1);
  });
});
