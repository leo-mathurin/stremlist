import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowAutomaticReload,
  canPreloadUnasked,
  claimAutomaticReload,
  refreshPageFiles,
} from "../page-loading.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test("a page that did not download reloads by itself only once", () => {
  const storage = memoryStorage();
  assert.equal(
    claimAutomaticReload(() => storage, true),
    true,
  );
  assert.equal(
    claimAutomaticReload(() => storage, true),
    false,
  );
});

test("after a page opened, a later release can reload the tab again", () => {
  const storage = memoryStorage();
  claimAutomaticReload(() => storage, true);
  allowAutomaticReload(() => storage);
  assert.equal(
    claimAutomaticReload(() => storage, true),
    true,
  );
});

test("offline, the page does not reload and keeps its automatic reload", () => {
  const storage = memoryStorage();
  assert.equal(
    claimAutomaticReload(() => storage, false),
    false,
  );
  assert.equal(
    claimAutomaticReload(() => storage, true),
    true,
  );
});

test("a tab whose storage is blocked, full or forgetful never reloads by itself", () => {
  const blocked = () => {
    throw new Error("SecurityError");
  };
  const full = { ...memoryStorage(), setItem: blocked };
  const forgetful = { ...memoryStorage(), setItem: () => {} };
  assert.equal(claimAutomaticReload(blocked, true), false);
  assert.equal(
    claimAutomaticReload(() => full, true),
    false,
  );
  assert.equal(
    claimAutomaticReload(() => forgetful, true),
    false,
  );
  assert.doesNotThrow(() => allowAutomaticReload(blocked));
});

test("data saving and 2G connections do not download pages early", () => {
  assert.equal(canPreloadUnasked(undefined), true);
  assert.equal(canPreloadUnasked({ effectiveType: "4g" }), true);
  assert.equal(canPreloadUnasked({ effectiveType: "3g" }), true);
  assert.equal(canPreloadUnasked({ effectiveType: "2g" }), false);
  assert.equal(canPreloadUnasked({ effectiveType: "slow-2g" }), false);
  assert.equal(
    canPreloadUnasked({ effectiveType: "4g", saveData: true }),
    false,
  );
});

test("a reload follows even when a file of the page is still missing", async () => {
  const asked: string[] = [];
  await refreshPageFiles(["/a.js", "/b.js"], async (file, init) => {
    asked.push(`${file} ${init.cache}`);
    if (file === "/a.js") throw new TypeError("Failed to fetch");
    return new Response("b");
  });
  assert.deepEqual(asked, ["/a.js no-cache", "/b.js no-cache"]);
});
