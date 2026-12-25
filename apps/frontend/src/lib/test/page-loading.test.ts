import assert from "node:assert/strict";
import { test } from "node:test";
import { canPreloadUnasked, claimAutomaticReload } from "../page-loading.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const now = Date.UTC(2026, 11, 25);

test("a page that did not download reloads by itself once a minute", () => {
  const storage = memoryStorage();
  assert.equal(claimAutomaticReload({ storage, online: true, now }), true);
  assert.equal(
    claimAutomaticReload({ storage, online: true, now: now + 59_000 }),
    false,
  );
  assert.equal(
    claimAutomaticReload({ storage, online: true, now: now + 60_000 }),
    true,
  );
});

test("offline, the page does not reload and keeps its automatic reload", () => {
  const storage = memoryStorage();
  assert.equal(claimAutomaticReload({ storage, online: false, now }), false);
  assert.equal(claimAutomaticReload({ storage, online: true, now }), true);
});

test("only a fast connection without data saving downloads pages early", () => {
  assert.equal(canPreloadUnasked(undefined), true);
  assert.equal(canPreloadUnasked({ effectiveType: "4g" }), true);
  assert.equal(canPreloadUnasked({ effectiveType: "3g" }), false);
  assert.equal(
    canPreloadUnasked({ effectiveType: "4g", saveData: true }),
    false,
  );
});
