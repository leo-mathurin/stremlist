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
import app from "../../index.js";
import {
  forgetAccountContextCache,
  getAccountContext,
  invalidateAccountContext,
} from "../account-context.js";
import { forgetLastFetchedThrottle } from "../accounts.js";
import { getConnectionAccess } from "../connections.js";
import {
  findCachedMeta,
  forgetMemoryCache,
  writeCachedList,
} from "../list-cache.js";
import {
  LIST_IDS,
  movie,
  seedAccount,
  seedConnection,
  seedList,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture.js";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils.js";
import { FakeImdb } from "../../test/helpers/imdb.test-utils.js";
import {
  metaBody,
  metasBody,
  readJson,
  streamsBody,
  stremioManifest,
} from "../../test/helpers/json.js";
import { cache } from "../../test/helpers/list-cache.test-utils.js";
import {
  callRpc,
  db,
  postgrestRequests,
  resetRpc,
  rpcCalls,
  rpcHandlers,
} from "../../test/helpers/mock-supabase.js";
import { useMswServer } from "../../test/helpers/msw.test-utils.js";
import { r2Objects, resetR2 } from "../../test/helpers/r2.test-utils.js";
import { rpcError } from "../../test/helpers/supabase/rpc.js";
import { FakeTrakt, useTraktApp } from "../../test/helpers/trakt.test-utils.js";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();

const SHAWSHANK = movie("tt0111161", {
  name: "The Shawshank Redemption",
  genres: ["Drama"],
});
const GODFATHER = movie("tt0068646", {
  name: "The Godfather",
  genres: ["Crime"],
});

const PLEX_REF = "users/leo/lists/plex-1";
const TRAKT_REF = "me/watchlist";

const fullAnswerSchema = z.object({
  etag: z.string(),
  account: z.unknown(),
});
const manifestCatalogKeySchema = z.object({
  catalogKey: z.string().optional(),
});

function clearLog() {
  postgrestRequests.length = 0;
  rpcCalls.length = 0;
}

function spyAccountContextResponses() {
  const answers: unknown[] = [];
  const arm = () => {
    rpcHandlers.set("stremio_account_context", async (args) => {
      rpcHandlers.delete("stremio_account_context");
      const result = await callRpc("stremio_account_context", args);
      answers.push(result.data);
      return result;
    });
  };
  arm();
  return { answers, rearm: arm };
}

beforeEach(() => {
  useTraktApp();
  useTestEncryptionKey();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  forgetAccountContextCache();
  forgetLastFetchedThrottle();
  imdb.reset();
  trakt.reset();
  server.use(imdb.handler, trakt.handler);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Stremio hot path request counts and etag validation", () => {
  it("makes one account-context RPC per warm /catalog, /meta, /manifest.json and /stream, with etag-only repeat answers", async () => {
    const account = seedAccount({
      actions_enabled: true,
      action_providers: ["trakt"],
    });
    seedConnection(account.id, "trakt");
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "trakt",
      source_ref: TRAKT_REF,
      position: 0,
    });
    seedList(account.id, {
      id: LIST_IDS[1],
      provider: "imdb",
      source_ref: "ur12345678",
      position: 1,
    });
    cache.seed(LIST_IDS[0], [SHAWSHANK], new Date(), {
      provider: "trakt",
      sourceRef: TRAKT_REF,
    });
    cache.seed(LIST_IDS[1], [GODFATHER], new Date(), {
      provider: "imdb",
      sourceRef: "ur12345678",
    });

    const conn = await getConnectionAccess(account.id, "trakt");
    if (!conn) throw new Error("expected trakt connection");
    r2Objects.set(
      `connections/${account.id}/trakt/membership.json`,
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        authorization: conn.authorization,
        username: conn.username,
        membership: {
          watchlist: [],
          watched: [],
          watchedEpisodes: [],
          ratings: {},
        },
      }),
    );

    const spy = spyAccountContextResponses();

    clearLog();
    const firstCatalog = await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect(firstCatalog.status).toBe(200);
    expect(
      (await readJson(firstCatalog, metasBody)).metas.map((m) => m.id),
    ).toEqual([SHAWSHANK.id]);
    expect(postgrestRequests).toEqual([
      { method: "POST", rpc: "stremio_account_context", query: "" },
    ]);
    expect(rpcCalls).toEqual([
      { name: "stremio_account_context", args: { p_key: account.id } },
    ]);
    const firstAnswer = fullAnswerSchema.parse(spy.answers[0]);

    spy.rearm();
    clearLog();
    const secondCatalog = await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect(secondCatalog.status).toBe(200);
    expect(
      (await readJson(secondCatalog, metasBody)).metas.map((m) => m.id),
    ).toEqual([SHAWSHANK.id]);
    expect(postgrestRequests).toEqual([
      { method: "POST", rpc: "stremio_account_context", query: "" },
    ]);
    expect(rpcCalls).toEqual([
      {
        name: "stremio_account_context",
        args: { p_key: account.id, p_etag: firstAnswer.etag },
      },
    ]);
    expect(spy.answers[1]).toEqual({ etag: firstAnswer.etag });

    spy.rearm();
    clearLog();
    const metaRes = await app.request(
      `/${account.id}/meta/movie/${SHAWSHANK.id}.json`,
    );
    expect(metaRes.status).toBe(200);
    expect((await readJson(metaRes, metaBody)).meta?.id).toBe(SHAWSHANK.id);
    expect(postgrestRequests).toEqual([
      { method: "POST", rpc: "stremio_account_context", query: "" },
    ]);
    expect(spy.answers[2]).toEqual({ etag: firstAnswer.etag });

    spy.rearm();
    clearLog();
    const manifestRes = await app.request(`/${account.id}/manifest.json`);
    expect(manifestRes.status).toBe(200);
    const manifest = await readJson(manifestRes, stremioManifest);
    expect(manifest.catalogs.map((c) => c.id)).toContain(
      `wl-${LIST_IDS[0]}-movie`,
    );
    expect(postgrestRequests).toEqual([
      { method: "POST", rpc: "stremio_account_context", query: "" },
    ]);
    expect(spy.answers[3]).toEqual({ etag: firstAnswer.etag });

    spy.rearm();
    clearLog();
    const streamRes = await app.request(
      `/${account.id}/stream/movie/${SHAWSHANK.id}.json`,
    );
    expect(streamRes.status).toBe(200);
    expect(
      (await readJson(streamRes, streamsBody)).streams.length,
    ).toBeGreaterThan(0);
    expect(postgrestRequests).toEqual([
      { method: "POST", rpc: "stremio_account_context", query: "" },
    ]);
    expect(spy.answers[4]).toEqual({ etag: firstAnswer.etag });
  });

  it("reads the connection row twice for one refresh of a private list: to load it, and to check it before publishing", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt");
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "trakt",
      source_ref: TRAKT_REF,
    });
    cache.seed(
      LIST_IDS[0],
      [SHAWSHANK],
      new Date(Date.now() - 8 * 24 * 60 * 60_000),
      { provider: "trakt", sourceRef: TRAKT_REF },
    );
    imdb.titles.set(SHAWSHANK.id, SHAWSHANK);
    trakt.serve("/users/me/watchlist", [SHAWSHANK]);

    clearLog();
    const res = await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect((await readJson(res, metasBody)).metas.map((m) => m.id)).toEqual([
      SHAWSHANK.id,
    ]);
    await background.settle();

    expect(
      [...r2Objects.keys()].filter((key) => key.includes("/history/")),
    ).toHaveLength(1);
    expect(
      postgrestRequests
        .filter((r) => r.method === "GET" && r.table === "connections")
        .map((r) => new URLSearchParams(r.query).get("select")),
    ).toEqual(["*", "authorization_version,provider_username,created_at"]);
  });

  it("adds one list_sync_status query per Plex source on /catalog, /manifest.json and matching /meta (zero on /meta miss)", async () => {
    const account = seedAccount();
    seedConnection(account.id, "plex", {
      accessToken: JSON.stringify({
        clientId: "00000000-0000-4000-8000-000000000001",
        token: "test-device",
      }),
    });
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "plex",
      source_ref: PLEX_REF,
      position: 0,
    });
    cache.seed(LIST_IDS[0], [SHAWSHANK], new Date(), {
      provider: "plex",
      sourceRef: PLEX_REF,
    });

    clearLog();
    const catalogRes = await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect(catalogRes.status).toBe(200);
    expect(
      (await readJson(catalogRes, metasBody)).metas.map((m) => m.id),
    ).toEqual([SHAWSHANK.id]);
    expect(postgrestRequests.map((r) => r.rpc ?? r.table)).toEqual([
      "stremio_account_context",
      "list_sync_status",
    ]);

    clearLog();
    const manifestRes = await app.request(`/${account.id}/manifest.json`);
    expect(manifestRes.status).toBe(200);
    expect(postgrestRequests.map((r) => r.rpc ?? r.table)).toEqual([
      "stremio_account_context",
      "list_sync_status",
    ]);

    clearLog();
    const metaHit = await app.request(
      `/${account.id}/meta/movie/${SHAWSHANK.id}.json`,
    );
    expect((await readJson(metaHit, metaBody)).meta?.id).toBe(SHAWSHANK.id);
    expect(postgrestRequests.map((r) => r.rpc ?? r.table)).toEqual([
      "stremio_account_context",
      "list_sync_status",
    ]);

    clearLog();
    const metaMiss = await app.request(
      `/${account.id}/meta/movie/tt9999999.json`,
    );
    expect((await readJson(metaMiss, metaBody)).meta).toBeNull();
    expect(postgrestRequests.map((r) => r.rpc ?? r.table)).toEqual([
      "stremio_account_context",
    ]);
  });

  it("coalesces concurrent context requests for the same key into one RPC", async () => {
    const account = seedAccount();
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "imdb",
      source_ref: "ur12345678",
    });
    cache.seed(LIST_IDS[0], [SHAWSHANK]);

    clearLog();
    const [a, b, c] = await Promise.all([
      app.request(`/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`),
      app.request(
        `/${account.id}/catalog/series/wl-${LIST_IDS[0]}-series.json`,
      ),
      app.request(`/${account.id}/manifest.json`),
    ]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(1);
  });

  it("throws the schema error of a malformed full context after one RPC", async () => {
    const account = seedAccount();
    rpcHandlers.set("stremio_account_context", () => ({
      data: { etag: "abc", account: { id: account.id } },
      error: null,
    }));

    clearLog();
    await expect(getAccountContext(account.id)).rejects.toBeInstanceOf(
      z.ZodError,
    );
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(1);
  });

  it("does not join a context RPC that started more than 50 ms earlier", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(start);
    const account = seedAccount();

    clearLog();
    const first = getAccountContext(account.id);
    vi.setSystemTime(start + 60);
    const second = getAccountContext(account.id);
    expect(second).not.toBe(first);
    await Promise.all([first, second]);
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(2);
  });

  it("never caches a null context so a legacy key created on /manifest.json is visible immediately", async () => {
    const legacyKey = "ur55555555";
    const before = await app.request(
      `/${legacyKey}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect((await readJson(before, metasBody)).metas).toEqual([]);

    const manifestRes = await app.request(`/${legacyKey}/manifest.json`);
    expect(manifestRes.status).toBe(200);
    const manifest = await readJson(manifestRes, stremioManifest);
    expect(manifest.behaviorHints.configurationRequired).toBe(false);
    expect(manifest.catalogs).toHaveLength(2);
  });

  it("reuses a validated public-only context for 1.5s across /catalog and /meta bursts while always revalidating /manifest.json", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(start);

    const account = seedAccount();
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "imdb",
      source_ref: "ur12345678",
    });
    cache.seed(LIST_IDS[0], [SHAWSHANK], new Date(start), {
      provider: "imdb",
      sourceRef: "ur12345678",
    });

    clearLog();
    expect((await app.request(`/${account.id}/manifest.json`)).status).toBe(
      200,
    );
    vi.setSystemTime(start + 400);
    expect(
      (
        await app.request(
          `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          `/${account.id}/catalog/series/wl-${LIST_IDS[0]}-series.json`,
        )
      ).status,
    ).toBe(200);
    expect(
      (await app.request(`/${account.id}/meta/movie/${SHAWSHANK.id}.json`))
        .status,
    ).toBe(200);
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(1);

    invalidateAccountContext(account.id);
    expect(
      (
        await app.request(
          `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
        )
      ).status,
    ).toBe(200);
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(2);

    vi.setSystemTime(start + 2_000);
    expect(
      (
        await app.request(
          `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
        )
      ).status,
    ).toBe(200);
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(3);
  });

  it("makes only one context RPC on a genuine catalog miss and blocks stale in-flight legacy alias commits after invalidation", async () => {
    const account = seedAccount({ legacy_imdb_user_id: "ur88888888" });
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "imdb",
      source_ref: "ur88888888",
    });

    clearLog();
    const missRes = await app.request(
      `/ur88888888/catalog/movie/wl-${LIST_IDS[1]}-movie.json`,
    );
    expect(missRes.status).toBe(200);
    expect((await readJson(missRes, metasBody)).metas).toEqual([]);
    expect(
      postgrestRequests.filter((r) => r.rpc === "stremio_account_context"),
    ).toHaveLength(1);

    forgetAccountContextCache();
    clearLog();
    const captured = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    rpcHandlers.set("stremio_account_context", async (args) => {
      rpcHandlers.delete("stremio_account_context");
      const result = await callRpc("stremio_account_context", args);
      captured.resolve();
      await gate.promise;
      return result;
    });
    const inFlightRead = getAccountContext("ur88888888");
    await captured.promise;
    db.getTable("lists")[0].catalog_title = "Updated Title";
    invalidateAccountContext(account.id);
    const concurrentAfterMutation = getAccountContext("ur88888888");
    expect((await concurrentAfterMutation)?.lists[0]?.catalogTitle).toBe(
      "Updated Title",
    );
    gate.resolve();
    await inFlightRead;

    const fresh = await getAccountContext("ur88888888");
    expect(fresh?.lists[0]?.catalogTitle).toBe("Updated Title");
  });
});

describe("cross-instance writes and disconnect/reconnect guarantees", () => {
  it("reflects a direct config change on the very next Stremio request", async () => {
    const account = seedAccount({ rpdb_api_key: null });
    seedList(account.id, {
      id: LIST_IDS[0],
      source_ref: "ur12345678",
      catalog_title: "Before",
    });
    cache.seed(LIST_IDS[0], [SHAWSHANK]);

    const first = await readJson(
      await app.request(`/${account.id}/manifest.json`),
      stremioManifest,
    );
    expect(first.catalogs[0].name).toContain("Before");

    db.getTable("lists")[0].catalog_title = "After";
    db.getTable("accounts")[0].rpdb_api_key = "rpdb-secret";

    const second = await readJson(
      await app.request(`/${account.id}/manifest.json`),
      stremioManifest,
    );
    expect(second.catalogs[0].name).toContain("After");
    expect(second.config?.[0]).toMatchObject({ default: "rpdb-secret" });
  });

  it.each(["delete", "rotate"] as const)(
    "serves no private Title on the very next request after a direct connection %s, then serves the new cache after reconnect",
    async (kind) => {
      const account = seedAccount();
      seedConnection(account.id, "trakt");
      seedList(account.id, {
        id: LIST_IDS[0],
        provider: "trakt",
        source_ref: TRAKT_REF,
      });
      cache.seed(LIST_IDS[0], [SHAWSHANK], new Date(), {
        provider: "trakt",
        sourceRef: TRAKT_REF,
      });

      const warmCatalog = await readJson(
        await app.request(
          `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
        ),
        metasBody,
      );
      expect(warmCatalog.metas.map((m) => m.id)).toEqual([SHAWSHANK.id]);

      const warmMeta = await readJson(
        await app.request(`/${account.id}/meta/movie/${SHAWSHANK.id}.json`),
        metaBody,
      );
      expect(warmMeta.meta?.id).toBe(SHAWSHANK.id);

      if (kind === "delete") {
        db.getTable("connections").splice(0);
      } else {
        db.getTable("connections")[0].authorization_version = randomUUID();
      }

      const afterMeta = await readJson(
        await app.request(`/${account.id}/meta/movie/${SHAWSHANK.id}.json`),
        metaBody,
      );
      expect(afterMeta.meta).toBeNull();

      trakt.fail("/users/me/watchlist", 401);
      const afterCatalog = await readJson(
        await app.request(
          `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
        ),
        metasBody,
      );
      expect(afterCatalog.metas.map((m) => m.id)).not.toContain(SHAWSHANK.id);

      if (kind === "delete") {
        seedConnection(account.id, "trakt", { accessToken: "reconnected" });
      }
      const conn = await getConnectionAccess(account.id, "trakt");
      if (!conn) throw new Error("expected connection");
      await writeCachedList(
        LIST_IDS[0],
        { metas: [GODFATHER] },
        new Date(),
        { provider: "trakt", sourceRef: TRAKT_REF },
        conn.identity,
      );

      const reconnectedCatalog = await readJson(
        await app.request(
          `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
        ),
        metasBody,
      );
      expect(reconnectedCatalog.metas.map((m) => m.id)).toEqual([GODFATHER.id]);
      const reconnectedMeta = await readJson(
        await app.request(`/${account.id}/meta/movie/${GODFATHER.id}.json`),
        metaBody,
      );
      expect(reconnectedMeta.meta?.id).toBe(GODFATHER.id);
    },
  );

  it("serves no private Title when the context RPC errors, even with warm caches", async () => {
    const account = seedAccount({
      actions_enabled: true,
      action_providers: ["trakt"],
    });
    seedConnection(account.id, "trakt");
    seedList(account.id, {
      id: LIST_IDS[0],
      provider: "trakt",
      source_ref: TRAKT_REF,
    });
    cache.seed(LIST_IDS[0], [SHAWSHANK], new Date(), {
      provider: "trakt",
      sourceRef: TRAKT_REF,
    });

    expect(
      (
        await readJson(
          await app.request(
            `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
          ),
          metasBody,
        )
      ).metas.map((m) => m.id),
    ).toEqual([SHAWSHANK.id]);

    rpcHandlers.set("stremio_account_context", () => rpcError("db timeout"));

    const catalogRes = await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect(catalogRes.status).toBe(500);
    expect((await readJson(catalogRes, metasBody)).metas).toEqual([]);

    const metaRes = await app.request(
      `/${account.id}/meta/movie/${SHAWSHANK.id}.json`,
    );
    expect(metaRes.status).toBe(200);
    expect((await readJson(metaRes, metaBody)).meta).toBeNull();

    const manifestRes = await app.request(`/${account.id}/manifest.json`);
    expect(manifestRes.status).toBe(200);
    const manifest = await readJson(manifestRes, stremioManifest);
    expect(manifest.behaviorHints.configurationRequired).toBe(true);

    const streamRes = await app.request(
      `/${account.id}/stream/movie/${SHAWSHANK.id}.json`,
    );
    expect(streamRes.status).toBe(200);
    expect((await readJson(streamRes, streamsBody)).streams).toEqual([]);
  });

  it("re-checks servesSource in findCachedMeta when a missing generation triggers a manifest refresh", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt");
    const firstConn = await getConnectionAccess(account.id, "trakt");
    if (!firstConn) throw new Error("expected connection");
    const source = { provider: "trakt", sourceRef: TRAKT_REF };
    const oldAuth = firstConn.identity.authorization;
    const oldKnown = {
      accountId: account.id,
      byProvider: new Map([["trakt" as const, { authorization: oldAuth }]]),
    };

    const newAuth = randomUUID();
    db.getTable("connections")[0].authorization_version = newAuth;
    const secondConn = await getConnectionAccess(account.id, "trakt");
    if (!secondConn) throw new Error("expected second connection");
    await writeCachedList(
      LIST_IDS[0],
      { metas: [SHAWSHANK] },
      new Date(),
      source,
      secondConn.identity,
    );
    const manifestBKey = `watchlists/${LIST_IDS[0]}/manifest.json`;
    const manifestBJson = r2Objects.get(manifestBKey);
    if (!manifestBJson) throw new Error("expected manifest B");

    forgetMemoryCache();
    await writeCachedList(
      LIST_IDS[0],
      { metas: [SHAWSHANK] },
      new Date(),
      source,
      firstConn.identity,
    );
    const manifestAJson = r2Objects.get(manifestBKey) ?? "{}";
    const manifestA = manifestCatalogKeySchema.parse(JSON.parse(manifestAJson));

    forgetMemoryCache();
    expect(
      await findCachedMeta(LIST_IDS[0], "movie", "tt9999999", source, oldKnown),
    ).toBeNull();

    r2Objects.set(manifestBKey, manifestBJson);
    if (manifestA.catalogKey) r2Objects.delete(manifestA.catalogKey);

    expect(
      await findCachedMeta(
        LIST_IDS[0],
        "movie",
        SHAWSHANK.id,
        source,
        oldKnown,
      ),
    ).toBeNull();
  });
});

describe("PATCH accounts diet", () => {
  it("never writes last_cache_served_at on stale fallback", async () => {
    const account = seedAccount();
    seedList(account.id, {
      id: LIST_IDS[0],
      source_ref: "ur12345678",
    });
    cache.seed(
      LIST_IDS[0],
      [SHAWSHANK],
      new Date(Date.now() - 48 * 60 * 60_000),
    );
    imdb.watchlists.set("ur12345678", "private");

    clearLog();
    const res = await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    expect(res.status).toBe(200);
    expect(
      postgrestRequests.filter(
        (r) => r.method === "PATCH" && r.table === "accounts",
      ),
    ).toEqual([]);
    expect(db.getTable("accounts")[0].last_cache_served_at).toBeNull();
  });

  it("throttles catalog-path last_fetched_at writes to once per 30 seconds, never throttling manual refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(start);

    const account = seedAccount({
      last_fetched_at: new Date(start - 10 * 60_000).toISOString(),
    });
    seedList(account.id, {
      id: LIST_IDS[0],
      source_ref: "ur11111111",
      position: 0,
    });
    seedList(account.id, {
      id: LIST_IDS[1],
      source_ref: "ur22222222",
      position: 1,
    });
    imdb.watchlists.set("ur11111111", [SHAWSHANK]);
    imdb.watchlists.set("ur22222222", [GODFATHER]);

    clearLog();
    await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    await background.settle();
    expect(
      postgrestRequests.filter(
        (r) => r.method === "PATCH" && r.table === "accounts",
      ),
    ).toHaveLength(0);
    expect(
      postgrestRequests.filter((r) => r.rpc === "record_catalog_refresh"),
    ).toHaveLength(1);
    expect(db.getTable("accounts")[0].last_fetched_at).toBe(
      new Date(start).toISOString(),
    );

    vi.setSystemTime(start + 20_000);
    clearLog();
    await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[1]}-movie.json`,
    );
    await background.settle();
    expect(
      postgrestRequests.filter(
        (r) => r.method === "PATCH" && r.table === "accounts",
      ),
    ).toHaveLength(0);

    expect(db.getTable("accounts")[0].last_fetched_at).toBe(
      new Date(start).toISOString(),
    );
    vi.setSystemTime(start + 90_000);
    clearLog();
    const manualRes = await app.request(`/${account.id}/refresh`, {
      method: "POST",
    });
    expect(manualRes.status).toBe(200);
    await background.settle();
    expect(
      postgrestRequests.filter(
        (r) => r.method === "PATCH" && r.table === "accounts",
      ),
    ).toHaveLength(1);
    expect(db.getTable("accounts")[0].last_fetched_at).toBe(
      new Date(start + 90_000).toISOString(),
    );

    vi.setSystemTime(start + 90_000 + 30_000 + 1_000);
    cache.delete(LIST_IDS[0]);
    clearLog();
    await app.request(
      `/${account.id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`,
    );
    await background.settle();
    expect(
      postgrestRequests.filter(
        (r) => r.method === "PATCH" && r.table === "accounts",
      ),
    ).toHaveLength(0);
    expect(db.getTable("accounts")[0].last_fetched_at).toBe(
      new Date(start + 121_000).toISOString(),
    );
  });
});
