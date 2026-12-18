import { resolve } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vite-plus/test";
import { createTestHarness } from "wrangler";
import { getPosters, getTranslations } from "../db";
import type { Env } from "../index";
import { FOUND_TTL_MS, MISSING_TTL_MS, pruneExpired } from "../prune";
import { MAX_BATCH_SIZE } from "../validation";

const TOKEN = "test-title-cache-secret";
const CONFIG_PATH = resolve(import.meta.dirname, "../../wrangler.jsonc");

const server = createTestHarness({
  workers: [
    {
      configPath: CONFIG_PATH,
      secrets: { TITLE_CACHE_TOKEN: TOKEN },
    },
  ],
});

const worker = server.getWorker<Env>();

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` },
) {
  return server.fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function readRowsWritten(response: { json(): Promise<unknown> }) {
  const payload: unknown = await response.json();
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("rows_written" in payload) ||
    typeof payload.rows_written !== "number"
  ) {
    throw new Error(
      `Expected rows_written number, got ${JSON.stringify(payload)}`,
    );
  }
  return payload.rows_written;
}

async function readRows(response: { json(): Promise<unknown> }) {
  const payload: unknown = await response.json();
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("rows" in payload) ||
    !Array.isArray(payload.rows)
  ) {
    throw new Error(`Expected rows array, got ${JSON.stringify(payload)}`);
  }
  const rows: unknown[] = payload.rows;
  return rows;
}

function imdbIdsOf(rows: unknown[]) {
  return rows.map((row) => {
    if (
      typeof row !== "object" ||
      row === null ||
      !("imdb_id" in row) ||
      typeof row.imdb_id !== "string"
    ) {
      throw new Error(`Expected row with imdb_id, got ${JSON.stringify(row)}`);
    }
    return row.imdb_id;
  });
}

beforeAll(async () => {
  await server.listen();
  await worker.applyD1Migrations("DB");
});

beforeEach(async () => {
  const env = await worker.getEnv();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM title_translations"),
    env.DB.prepare("DELETE FROM title_posters"),
  ]);
});

afterAll(async () => {
  await server.close();
});

describe("title-cache Worker", () => {
  it("rejects missing, invalid, or non-Bearer auth tokens and unknown routes/methods", async () => {
    const missingAuth = await post(
      "/translations/get",
      { language: "it-IT", ids: ["tt0111161"] },
      {},
    );
    expect(missingAuth.status).toBe(401);

    const wrongToken = await post(
      "/translations/get",
      { language: "it-IT", ids: ["tt0111161"] },
      { Authorization: "Bearer wrong-secret" },
    );
    expect(wrongToken.status).toBe(401);

    const basicScheme = await post(
      "/posters/get",
      { source: "tmdb", ids: ["tt0111161"] },
      { Authorization: `Basic ${TOKEN}` },
    );
    expect(basicScheme.status).toBe(401);

    const wrongMethod = await server.fetch("/translations/get", {
      method: "GET",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(wrongMethod.status).toBe(405);

    const unknownPath = await post("/unknown", {});
    expect(unknownPath.status).toBe(404);
  });

  it("rejects invalid JSON, invalid IDs, unknown poster sources, and batches over 500", async () => {
    expect((await post("/translations/get", "{not-json")).status).toBe(400);
    expect(
      (await post("/translations/get", { language: "it-IT", ids: ["bad"] }))
        .status,
    ).toBe(400);
    expect(
      (await post("/posters/get", { source: "imdb", ids: ["tt0111161"] }))
        .status,
    ).toBe(400);

    const tooManyIds = Array.from(
      { length: MAX_BATCH_SIZE + 1 },
      (_, index) => `tt${String(1_000_000 + index)}`,
    );
    expect(
      (await post("/translations/get", { language: "it-IT", ids: tooManyIds }))
        .status,
    ).toBe(400);
    expect(
      (await post("/posters/get", { source: "tmdb", ids: tooManyIds })).status,
    ).toBe(400);
  });

  it("stores a translation longer than 10,000 characters cut to the limit", async () => {
    const put = await post("/translations/put", {
      language: "de-DE",
      rows: [
        {
          imdb_id: "tt0000042",
          title: "Titel",
          description: "x".repeat(10_050),
          checked_at: "2026-12-01T12:00:00.000Z",
        },
      ],
    });
    expect(put.status).toBe(200);
    const rows = await readRows(
      await post("/translations/get", {
        language: "de-DE",
        ids: ["tt0000042"],
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({ description: "x".repeat(10_000) }),
    ]);
  });

  it("round-trips translations and posters, and writes 0 rows for unchanged or older upserts", async () => {
    const t1 = "2026-12-01T12:00:00.000Z";
    const t0 = "2026-11-30T12:00:00.000Z";
    const t2 = "2026-12-02T12:00:00.000Z";

    const putTrans1 = await post("/translations/put", {
      language: "it-IT",
      rows: [
        {
          imdb_id: "tt15239678",
          title: "Dune - Parte due",
          description: "Trama italiana.",
          checked_at: t1,
        },
        {
          imdb_id: "tt0078748",
          title: null,
          description: null,
          checked_at: t1,
        },
      ],
    });
    expect(putTrans1.status).toBe(200);
    expect(await readRowsWritten(putTrans1)).toBe(2);

    const getTrans = await post("/translations/get", {
      language: "it-IT",
      ids: ["tt15239678", "tt0078748", "tt9999999"],
    });
    expect(getTrans.status).toBe(200);
    expect(await readRows(getTrans)).toEqual(
      expect.arrayContaining([
        {
          imdb_id: "tt15239678",
          title: "Dune - Parte due",
          description: "Trama italiana.",
          checked_at: t1,
        },
        {
          imdb_id: "tt0078748",
          title: null,
          description: null,
          checked_at: t1,
        },
      ]),
    );

    const unchangedTrans = await post("/translations/put", {
      language: "it-IT",
      rows: [
        {
          imdb_id: "tt15239678",
          title: "Dune - Parte due",
          description: "Trama italiana.",
          checked_at: t1,
        },
        {
          imdb_id: "tt0078748",
          title: null,
          description: null,
          checked_at: t0,
        },
      ],
    });
    expect(unchangedTrans.status).toBe(200);
    expect(await readRowsWritten(unchangedTrans)).toBe(0);

    const changedTrans = await post("/translations/put", {
      language: "it-IT",
      rows: [
        {
          imdb_id: "tt15239678",
          title: "Dune: Parte Due",
          description: "Trama italiana.",
          checked_at: t2,
        },
        {
          imdb_id: "tt0078748",
          title: null,
          description: null,
          checked_at: t2,
        },
      ],
    });
    expect(changedTrans.status).toBe(200);
    expect(await readRowsWritten(changedTrans)).toBe(2);

    const putPosters1 = await post("/posters/put", {
      source: "tmdb",
      rows: [
        { imdb_id: "tt0111161", poster: "/shawshank.jpg", checked_at: t1 },
        { imdb_id: "tt0078748", poster: null, checked_at: t1 },
      ],
    });
    expect(putPosters1.status).toBe(200);
    expect(await readRowsWritten(putPosters1)).toBe(2);

    const unchangedPosters = await post("/posters/put", {
      source: "tmdb",
      rows: [
        { imdb_id: "tt0111161", poster: "/shawshank.jpg", checked_at: t0 },
        { imdb_id: "tt0078748", poster: null, checked_at: t1 },
      ],
    });
    expect(unchangedPosters.status).toBe(200);
    expect(await readRowsWritten(unchangedPosters)).toBe(0);

    const olderPoster = await post("/posters/put", {
      source: "tmdb",
      rows: [{ imdb_id: "tt0111161", poster: null, checked_at: t0 }],
    });
    expect(await readRowsWritten(olderPoster)).toBe(0);

    const getPostersRes = await post("/posters/get", {
      source: "tmdb",
      ids: ["tt0111161", "tt0078748"],
    });
    expect(getPostersRes.status).toBe(200);
    expect(await readRows(getPostersRes)).toEqual(
      expect.arrayContaining([
        { imdb_id: "tt0111161", poster: "/shawshank.jpg", checked_at: t1 },
        { imdb_id: "tt0078748", poster: null, checked_at: t1 },
      ]),
    );
  });

  it("handles 500 IDs in a single json_each query with 1 row written per WITHOUT ROWID row", async () => {
    const checkedAt = "2026-12-07T00:00:00.000Z";
    const ids = Array.from(
      { length: MAX_BATCH_SIZE },
      (_, index) => `tt${String(2_000_000 + index)}`,
    );

    const putTrans = await post("/translations/put", {
      language: "fr-FR",
      rows: ids.map((imdbId, index) => ({
        imdb_id: imdbId,
        title: `Titre ${index}`,
        description: `Synopsis ${index}`,
        checked_at: checkedAt,
      })),
    });
    expect(putTrans.status).toBe(200);
    expect(await readRowsWritten(putTrans)).toBe(MAX_BATCH_SIZE);

    const putTransAgain = await post("/translations/put", {
      language: "fr-FR",
      rows: ids.map((imdbId, index) => ({
        imdb_id: imdbId,
        title: `Titre ${index}`,
        description: `Synopsis ${index}`,
        checked_at: checkedAt,
      })),
    });
    expect(putTransAgain.status).toBe(200);
    expect(await readRowsWritten(putTransAgain)).toBe(0);

    const getTrans = await post("/translations/get", {
      language: "fr-FR",
      ids,
    });
    expect(getTrans.status).toBe(200);
    expect(await readRows(getTrans)).toHaveLength(MAX_BATCH_SIZE);

    const putPosters = await post("/posters/put", {
      source: "tvdb",
      rows: ids.map((imdbId, index) => ({
        imdb_id: imdbId,
        poster: `https://artworks.thetvdb.com/banners/posters/${index}.jpg`,
        checked_at: checkedAt,
      })),
    });
    expect(putPosters.status).toBe(200);
    expect(await readRowsWritten(putPosters)).toBe(MAX_BATCH_SIZE);

    const getPostersRes = await post("/posters/get", {
      source: "tvdb",
      ids,
    });
    expect(getPostersRes.status).toBe(200);
    expect(await readRows(getPostersRes)).toHaveLength(MAX_BATCH_SIZE);

    const env = await worker.getEnv();
    const directTrans = await getTranslations(env.DB, "fr-FR", ids.slice(0, 5));
    const directPosters = await getPosters(env.DB, "tvdb", ids.slice(0, 5));
    const missingTrans = await getTranslations(env.DB, "fr-FR", [
      "tt9000001",
      "tt9000002",
      "tt9000003",
      "tt9000004",
      "tt9000005",
    ]);
    expect(directTrans.rows).toHaveLength(5);
    expect(directTrans.rowsRead).toBe(10);
    expect(directPosters.rows).toHaveLength(5);
    expect(directPosters.rowsRead).toBe(10);
    expect(missingTrans.rows).toEqual([]);
    expect(missingTrans.rowsRead).toBe(5);
  });

  it("reads each table about once per prune run, whatever the number of batches", async () => {
    const now = Date.now();
    const fresh = new Date(now - 24 * 60 * 60_000).toISOString();
    const expired = new Date(now - FOUND_TTL_MS - 60_000).toISOString();
    const rows = Array.from({ length: 60 }, (_, index) => ({
      imdb_id: `tt${String(index).padStart(7, "0")}`,
      title: `Title ${index}`,
      description: null,
      checked_at: index >= 40 && index % 2 === 0 ? expired : fresh,
    }));
    await post("/translations/put", { language: "pt-BR", rows });

    const env = await worker.getEnv();
    const result = await pruneExpired(env.DB, {
      nowMs: now,
      batchSize: 2,
      maxBatches: 20,
    });
    expect(result.translationsDeleted).toBe(10);
    expect(result.batches).toBe(7);
    expect(result.rowsRead).toBeGreaterThanOrEqual(rows.length);
    expect(result.rowsRead).toBeLessThan(rows.length * 2);
  });

  it("prunes expired rows in bounded batches and through the scheduled Cron Trigger", async () => {
    const now = Date.now();
    const freshFound = new Date(now - 10 * 24 * 60 * 60_000).toISOString();
    const expiredFound = new Date(now - FOUND_TTL_MS - 60_000).toISOString();
    const freshMissing = new Date(now - 3 * 24 * 60 * 60_000).toISOString();
    const expiredMissing = new Date(
      now - MISSING_TTL_MS - 60_000,
    ).toISOString();

    await post("/translations/put", {
      language: "es-ES",
      rows: [
        {
          imdb_id: "tt0000001",
          title: "Fresh Found",
          description: null,
          checked_at: freshFound,
        },
        {
          imdb_id: "tt0000002",
          title: "Expired Found 1",
          description: null,
          checked_at: expiredFound,
        },
        {
          imdb_id: "tt0000003",
          title: "Expired Found 2",
          description: null,
          checked_at: expiredFound,
        },
        {
          imdb_id: "tt0000004",
          title: null,
          description: null,
          checked_at: freshMissing,
        },
        {
          imdb_id: "tt0000005",
          title: null,
          description: null,
          checked_at: expiredMissing,
        },
      ],
    });

    await post("/posters/put", {
      source: "tmdb",
      rows: [
        { imdb_id: "tt0000001", poster: "/fresh.jpg", checked_at: freshFound },
        {
          imdb_id: "tt0000002",
          poster: "/expired.jpg",
          checked_at: expiredFound,
        },
        { imdb_id: "tt0000003", poster: null, checked_at: freshMissing },
        { imdb_id: "tt0000004", poster: null, checked_at: expiredMissing },
      ],
    });

    const env = await worker.getEnv();
    const bounded = await pruneExpired(env.DB, {
      nowMs: now,
      batchSize: 1,
      maxBatches: 1,
    });
    expect(bounded.translationsDeleted).toBe(1);
    expect(bounded.postersDeleted).toBe(1);
    expect(bounded.rowsWritten).toBe(2);

    const scheduledResult = await worker.scheduled({
      cron: "17 3 * * *",
      scheduledTime: new Date(now),
    });
    expect(scheduledResult.outcome).toBe("ok");

    const remainingTrans = await readRows(
      await post("/translations/get", {
        language: "es-ES",
        ids: ["tt0000001", "tt0000002", "tt0000003", "tt0000004", "tt0000005"],
      }),
    );
    expect(imdbIdsOf(remainingTrans)).toEqual(["tt0000001", "tt0000004"]);

    const remainingPosters = await readRows(
      await post("/posters/get", {
        source: "tmdb",
        ids: ["tt0000001", "tt0000002", "tt0000003", "tt0000004"],
      }),
    );
    expect(imdbIdsOf(remainingPosters)).toEqual(["tt0000001", "tt0000003"]);
  });
});

describe("title-cache Worker without configured secret", () => {
  const unconfiguredServer = createTestHarness({
    workers: [{ configPath: CONFIG_PATH }],
  });

  beforeAll(async () => {
    await unconfiguredServer.listen();
  });

  afterAll(async () => {
    await unconfiguredServer.close();
  });

  it("refuses requests with 503 when TITLE_CACHE_TOKEN is unset", async () => {
    const response = await unconfiguredServer.fetch("/translations/get", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ language: "it-IT", ids: ["tt0111161"] }),
    });
    expect(response.status).toBe(503);
  });
});
