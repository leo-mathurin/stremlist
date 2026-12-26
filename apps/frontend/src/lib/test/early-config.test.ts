import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { earlyConfigScript, fetchWithEarlyConfig } from "../early-config";

const KEY = `sl_${"a".repeat(22)}`;
const OTHER_KEY = `sl_${"b".repeat(22)}`;
let requests: string[] = [];
let firstAnswer: number | "dropped" = 200;
let backend = "";

const server = createServer((request, response) => {
  requests.push(request.url ?? "");
  const early = requests.length === 1;
  if (early && firstAnswer === "dropped") {
    request.socket.destroy();
    return;
  }
  response.statusCode = early && firstAnswer !== "dropped" ? firstAnswer : 200;
  response.end(early ? "early" : "late");
});

function openPage(search: string, hash = "", pathname = "/configure") {
  const window: Partial<Window> = {};
  runInNewContext(earlyConfigScript(`${backend}/`), {
    window,
    location: { search, hash, pathname },
    fetch,
    URLSearchParams,
  });
  Object.assign(globalThis, { window });
}

const load = async (accountKey: string) =>
  (
    await fetchWithEarlyConfig(accountKey)(`${backend}/${accountKey}/config`)
  ).text();

beforeEach(async () => {
  requests = [];
  firstAnswer = 200;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  backend = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  Reflect.deleteProperty(globalThis, "window");
  server.closeAllConnections();
  server.close();
  await once(server, "close");
});

test("the app uses the early answer once", async () => {
  openPage(`?account=${KEY}`);
  assert.equal(await load(KEY), "early");
  assert.deepEqual(requests, [`/${KEY}/config`]);
  assert.equal(await load(KEY), "late");
});

test("an early 404 is an answer", async () => {
  firstAnswer = 404;
  openPage(`?userId=${KEY}`, "", "/");
  assert.equal(await load(KEY), "early");
  assert.equal(requests.length, 1);
});

for (const failure of ["dropped", 503] as const) {
  test(`the app asks again when the early request ends with ${failure}`, async () => {
    firstAnswer = failure;
    openPage(`?account=${KEY}`);
    assert.equal(await load(KEY), "late");
  });
}

test("another account does not get the early answer", async () => {
  openPage(`?account=${KEY}`);
  await load(OTHER_KEY);
  assert.ok(requests.includes(`/${OTHER_KEY}/config`));
});

test("no early request without a valid key, or on a return from sign-in", async () => {
  openPage("");
  openPage("?account=../providers");
  openPage(`?account=${KEY}`, "#answer=1");
  openPage(`?account=${KEY}`, "", "/");
  await load(KEY);
  assert.equal(requests.length, 1);
});
