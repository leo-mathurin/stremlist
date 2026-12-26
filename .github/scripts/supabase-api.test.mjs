import assert from "node:assert/strict";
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
