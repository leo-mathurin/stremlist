import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createdExtensions, localMigrations } from "./supabase-api.mjs";

test("finds the extensions a migration creates", () => {
  assert.deepEqual(
    createdExtensions(`
      CREATE EXTENSION IF NOT EXISTS pg_cron;
      create extension "pgcrypto" with schema extensions;
      CREATE   EXTENSION
        vector;
    `),
    ["pg_cron", "pgcrypto", "vector"],
  );
});

test("ignores extensions in comments", () => {
  assert.deepEqual(
    createdExtensions(`
      -- CREATE EXTENSION pg_cron;
      /* create extension
         vector; */
      SELECT 1;
    `),
    [],
  );
});

test("every migration file name has a version and a name", () => {
  assert.ok(localMigrations().length > 0);
});

test("refuses two migrations with the same version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "20261225090000_pinned.sql"), "");
  writeFileSync(join(dir, "20261225090001_other.sql"), "");
  assert.equal(localMigrations(dir).length, 2);
  writeFileSync(join(dir, "20261225090000_visits.sql"), "");
  assert.throws(
    () => localMigrations(dir),
    /20261225090000: pinned and visits/,
  );
});
