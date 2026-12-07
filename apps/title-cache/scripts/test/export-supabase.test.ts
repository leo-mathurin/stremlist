import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestHarness } from "wrangler";
import type { Env } from "../../src/index";
import { FOUND_TTL_MS, MISSING_TTL_MS } from "../../src/prune";
import { buildBackfillFiles, sqlLiteral } from "../export-supabase";

const CONFIG_PATH = resolve(import.meta.dirname, "../../wrangler.jsonc");

describe("export-supabase backfill SQL generator", () => {
  const server = createTestHarness({
    workers: [{ configPath: CONFIG_PATH }],
  });
  const worker = server.getWorker<Env>();

  beforeAll(async () => {
    await server.listen();
    await worker.applyD1Migrations("DB");
  });

  afterAll(async () => {
    await server.close();
  });

  it("escapes quotes, NULLs, and NUL bytes safely", () => {
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral("L'homme\u0000")).toBe("'L''homme'");
  });

  it("filters expired rows, splits files under the daily write limit, and executes cleanly in local D1", async () => {
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    const freshTs = "2026-12-05T10:00:00+00:00";
    const expiredFoundTs = new Date(now - FOUND_TTL_MS - 60_000).toISOString();
    const expiredMissingTs = new Date(
      now - MISSING_TTL_MS - 60_000,
    ).toISOString();

    const result = buildBackfillFiles(
      [
        {
          language: "fr-FR",
          imdb_id: "tt0000001",
          title: "L'Odyssée",
          description: "Un film d'aventure.",
          checked_at: freshTs,
        },
        {
          language: "fr-FR",
          imdb_id: "tt0000002",
          title: null,
          description: null,
          checked_at: freshTs,
        },
        {
          language: "fr-FR",
          imdb_id: "tt0000003",
          title: "Expired",
          description: null,
          checked_at: expiredFoundTs,
        },
        {
          language: "fr-FR",
          imdb_id: "tt0000004",
          title: null,
          description: null,
          checked_at: expiredMissingTs,
        },
      ],
      [
        {
          source: "tmdb",
          imdb_id: "tt0000001",
          poster: "/odyssey.jpg",
          checked_at: freshTs,
        },
        {
          source: "tvdb",
          imdb_id: "tt0000002",
          poster: null,
          checked_at: freshTs,
        },
      ],
      { nowMs: now, maxWritesPerDay: 3, rowsPerStatement: 2 },
    );

    expect(result.exportedTranslations).toBe(2);
    expect(result.skippedTranslations).toBe(2);
    expect(result.exportedPosters).toBe(2);
    expect(result.skippedPosters).toBe(0);
    expect(result.files.map((file) => [file.filename, file.rowCount])).toEqual([
      ["day-01.sql", 3],
      ["day-02.sql", 1],
    ]);

    const env = await worker.getEnv();
    for (const file of result.files) {
      const statements = file.sql
        .split(";\n")
        .map((stmt) => stmt.trim())
        .filter((stmt) => stmt.length > 0);
      for (const stmt of statements) {
        const execResult = await env.DB.prepare(stmt).run();
        expect(execResult.success).toBe(true);
      }
    }

    const translations = await env.DB.prepare(
      "SELECT language, imdb_id, title, description, checked_at FROM title_translations ORDER BY imdb_id",
    ).all();
    expect(translations.results).toEqual([
      {
        language: "fr-FR",
        imdb_id: "tt0000001",
        title: "L'Odyssée",
        description: "Un film d'aventure.",
        checked_at: "2026-12-05T10:00:00.000Z",
      },
      {
        language: "fr-FR",
        imdb_id: "tt0000002",
        title: null,
        description: null,
        checked_at: "2026-12-05T10:00:00.000Z",
      },
    ]);

    let rerunWrites = 0;
    for (const file of result.files) {
      const statements = file.sql
        .split(";\n")
        .map((stmt) => stmt.trim())
        .filter((stmt) => stmt.length > 0);
      for (const stmt of statements) {
        const execResult = await env.DB.prepare(stmt).run();
        rerunWrites += execResult.meta.rows_written;
      }
    }
    expect(rerunWrites).toBe(0);

    await env.DB.prepare(
      "UPDATE title_translations SET title = 'Trouvé', checked_at = '2026-12-06T10:00:00.000Z' WHERE imdb_id = 'tt0000002'",
    ).run();
    for (const file of result.files) {
      for (const stmt of file.sql.split(";\n")) {
        if (stmt.trim().length > 0) await env.DB.prepare(stmt).run();
      }
    }
    const newer = await env.DB.prepare(
      "SELECT title, checked_at FROM title_translations WHERE imdb_id = 'tt0000002'",
    ).first();
    expect(newer).toEqual({
      title: "Trouvé",
      checked_at: "2026-12-06T10:00:00.000Z",
    });
  });
});
