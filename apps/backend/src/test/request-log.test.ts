import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import app from "../index.js";

const ACCOUNT_KEY = "sl_0000000000000000000000";

function percentEncode(value: string, depth = 1) {
  const percent = `%${"25".repeat(depth - 1)}`;
  return Array.from(value)
    .map((character) => percent + character.charCodeAt(0).toString(16))
    .join("");
}

beforeEach(() => {
  vi.stubEnv("NO_COLOR", "1");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function linesOf(path: string, init?: RequestInit) {
  const log = vi.spyOn(console, "log");
  log.mockClear();
  await app.request(path, init);
  return log.mock.calls.map((args) => args.join(" "));
}

it("prints one line with the method, route, status and duration", async () => {
  expect(await linesOf(`/${ACCOUNT_KEY}/configure`)).toEqual([
    expect.stringMatching(/^--> GET \/\[redacted\]\/configure 302 \d+m?s$/),
  ]);
});

it("prints the finish line of an unknown route", async () => {
  expect(await linesOf("/unknown", { method: "POST" })).toEqual([
    expect.stringMatching(/^--> POST \/unknown 404 \d+m?s$/),
  ]);
});

const INSTALL_LINK = `stremio://api.example.com/${ACCOUNT_KEY}/manifest.json`;

it.each([
  ["path", `/${ACCOUNT_KEY}/x`, "/[redacted]/x"],
  ["later segment", `/x/${ACCOUNT_KEY}`, "/x/[redacted]"],
  ["query", `/x?account=${ACCOUNT_KEY}&a=1`, "/x?account=[redacted]&a=1"],
  [
    "two places",
    `/${ACCOUNT_KEY}/x?a=${ACCOUNT_KEY}`,
    "/[redacted]/x?a=[redacted]",
  ],
  [
    "encoded underscore",
    `/${ACCOUNT_KEY.replace("_", "%5F")}/x`,
    "/[redacted]/x",
  ],
  ["encoded key", `/${percentEncode(ACCOUNT_KEY)}/x`, "/[redacted]/x"],
  ["key encoded twice", `/${percentEncode(ACCOUNT_KEY, 2)}/x`, "/[redacted]/x"],
  ["cut key", `/${ACCOUNT_KEY.slice(0, -1)}/x`, "/[redacted]/x"],
  [
    "encoded install link",
    `/x?url=${encodeURIComponent(INSTALL_LINK)}`,
    "/x?url=stremio%3A%2F%2Fapi.example.com%2F[redacted]%2Fmanifest.json",
  ],
])("masks an account key: %s", async (_place, path, logged) => {
  expect(await linesOf(path)).toEqual([
    expect.stringContaining(`--> GET ${logged} 404 `),
  ]);
});

it.each(["ur12345678", "ur12", "urabc", "p.Ab3dEf9hIj", "ls123456789"])(
  "masks the legacy key %s as the first segment",
  async (key) => {
    for (const written of [key, percentEncode(key)]) {
      expect(await linesOf(`/${written}/x`)).toEqual([
        expect.stringContaining("--> GET /[redacted]/x 404 "),
      ]);
    }
  },
);

it.each(["ur12345678", "p.Ab3dEf9hIj", "ls123456789"])(
  "masks the legacy key %s in a query and an encoded link",
  async (key) => {
    const link = encodeURIComponent(encodeURIComponent(`/${key}/x`));
    expect(await linesOf(`/x?account=${key}&url=${link}`)).toEqual([
      expect.stringContaining(
        "--> GET /x?account=[redacted]&url=%252F[redacted]%252Fx 404 ",
      ),
    ]);
  },
);

it("keeps the rest of the route readable", async () => {
  const route =
    "/movie/11111111-1111-4111-8111-111111111111/search=urban%20legend&skip=100.json";
  expect(await linesOf(`/x${route}`)).toEqual([
    expect.stringContaining(`--> GET /x${route} 404 `),
  ]);
  expect(await linesOf("/x/series/tt0903747%3A1%3A2.json")).toEqual([
    expect.stringContaining("/x/series/tt0903747%3A1%3A2.json 404 "),
  ]);
});

it("masks the query of an OAuth callback", async () => {
  expect(
    await linesOf("/oauth/trakt/callback?code=secret&state=private"),
  ).toEqual([
    expect.stringContaining("--> GET /oauth/trakt/callback?[redacted] 302 "),
  ]);
});
