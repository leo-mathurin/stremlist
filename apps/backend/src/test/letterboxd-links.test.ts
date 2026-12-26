import { SOURCE_LINK_MAX_LENGTH } from "@stremlist/shared/constants";
import { HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { decryptSecret } from "../lib/crypto";
import { letterboxdProvider } from "../providers/letterboxd";
import {
  OWNER,
  postConfig,
  postJson,
  resetConfigTest,
} from "./helpers/config-api.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import { readJson } from "./helpers/json.js";
import {
  FakeLetterboxd,
  LETTERBOXD,
  letterboxdPage as page,
} from "./helpers/letterboxd.test-utils.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { FakeWikidata } from "./helpers/wikidata.test-utils.js";
import { z } from "zod";

const server = useMswServer();
useBackgroundTasks();
const letterboxd = new FakeLetterboxd();
const wikidata = new FakeWikidata();

const sourceRefBody = z.object({ sourceRef: z.string() }).loose();

const key = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

function shareLink(length: number) {
  const user = "u".repeat(40);
  const token = "T0k3n".repeat(4);
  const start = `letterboxd.com/${user}/list/`;
  const end = `/share/${token}/`;
  return `${start}${"a".repeat(length - start.length - end.length)}${end}`;
}

function resolve(input: string, ticket?: string) {
  return postJson("/links/resolve", { input, ticket });
}

beforeEach(() => {
  resetConfigTest();
  letterboxd.reset();
  wikidata.reset();
  server.use(...letterboxd.handlers, wikidata.handler);
  vi.stubEnv("CONNECTION_ENCRYPTION_KEY", key);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("long Letterboxd share links", () => {
  it("previews and saves the longest share link that the link check accepts", async () => {
    const link = shareLink(SOURCE_LINK_MAX_LENGTH);
    expect(link).toHaveLength(SOURCE_LINK_MAX_LENGTH);
    letterboxd.serveAll(page([1]));
    const checked = await readJson(await resolve(link), sourceRefBody);
    expect(checked).toMatchObject({ ok: true, provider: "letterboxd" });
    const { sourceRef } = checked;
    expect(sourceRef.startsWith("share/v1:")).toBe(true);

    const preview = await postJson("/lists/preview", {
      provider: "letterboxd",
      sourceRef,
      sortOption: "added_at-asc",
    });
    expect(preview.status).toBe(200);

    const saved = await postConfig(OWNER, {
      lists: [
        { provider: "letterboxd", sourceRef, sortOption: "added_at-asc" },
      ],
    });
    expect(saved.status).toBe(200);
  });

  it("refuses a longer link with a clear reason, before it reads Letterboxd", async () => {
    letterboxd.serveAll(page([1]));
    const res = await resolve(shareLink(SOURCE_LINK_MAX_LENGTH + 1));
    expect(await res.json()).toEqual({ ok: false, reason: "too_long" });
    expect(letterboxd.urls).toEqual([]);
    expect(wikidata.queries).toEqual([]);
  });
});

describe("renamed Letterboxd members", () => {
  it("follows a 301 to the new username and stores the new reference", async () => {
    letterboxd.redirect(
      `${LETTERBOXD}/oldname/watchlist/`,
      "/newname/watchlist/",
      301,
    );
    letterboxd.serve(`${LETTERBOXD}/newname/watchlist/`, page([1]));
    const res = await resolve("https://letterboxd.com/oldname/watchlist/");
    expect(await res.json()).toMatchObject({
      ok: true,
      sourceRef: "users/newname/watchlist",
      suggestedTitle: "newname's watchlist",
    });
  });

  it("reads a stored List at the new address of a renamed member", async () => {
    const newUrl = `${LETTERBOXD}/newname/list/top-10/`;
    letterboxd.redirect(`${LETTERBOXD}/oldname/list/top-10/`, newUrl, 301);
    letterboxd.serve(newUrl, page([1, 2]));
    const snapshot = await letterboxdProvider.fetchSource(
      "users/oldname/lists/top-10",
      { connection: null },
    );
    expect(snapshot.complete).toBe(true);
    expect(snapshot.entries.map((entry) => entry.title)).toEqual([
      "Film 1",
      "Film 2",
    ]);
  });

  it("follows a renamed member's share link and keeps its token encrypted", async () => {
    const token = "2OS5xaC1fJOBBvGv";
    const newPath = `/newname/list/top-10/share/${token}/`;
    letterboxd.redirect(
      `${LETTERBOXD}/oldname/list/top-10/share/${token}/`,
      newPath,
      301,
    );
    letterboxd.serve(`${LETTERBOXD}${newPath}`, page([1]));
    const res = await resolve(
      `https://letterboxd.com/oldname/list/top-10/share/${token}/`,
    );
    const body = await readJson(res, sourceRefBody);
    expect(body).toMatchObject({ ok: true, provider: "letterboxd" });
    const { sourceRef } = body;
    expect(sourceRef.startsWith("share/v1:")).toBe(true);
    expect(sourceRef).not.toContain(token);
    expect(decryptSecret(sourceRef.slice("share/".length))).toBe(
      `newname/list/top-10/share/${token}`,
    );
  });

  it.each([
    ["the home page", "/"],
    ["another kind of page", "/newname/films/"],
    ["another site", "https://example.com/newname/watchlist/"],
  ])("does not follow a redirect to %s", async (_, location) => {
    letterboxd.redirect(`${LETTERBOXD}/oldname/watchlist/`, location, 301);
    const res = await resolve("https://letterboxd.com/oldname/watchlist/");
    expect(await res.json()).toEqual({
      ok: false,
      reason: "unavailable",
      provider: "letterboxd",
    });
    expect(letterboxd.urls).toEqual([`${LETTERBOXD}/oldname/watchlist/`]);
    expect(wikidata.queries).toEqual([]);
  });
});

describe("a busy Letterboxd", () => {
  it("waits at least the 60 s pause after a 429 without Retry-After", async () => {
    letterboxd.serveAll(() => new HttpResponse("slow down", { status: 429 }));
    const res = await resolve("https://boxd.it/YtpP8");
    expect(await res.json()).toMatchObject({
      ok: false,
      reason: "queued",
      provider: "letterboxd",
      waitMs: 60_000,
    });
  });

  it("previews a List with the queue state after a 429", async () => {
    letterboxd.serveAll(
      () =>
        new HttpResponse("slow down", {
          status: 429,
          headers: { "Retry-After": "90" },
        }),
    );
    const preview = await postJson("/lists/preview", {
      provider: "letterboxd",
      sourceRef: "users/leo/watchlist",
      sortOption: "added_at-asc",
    });
    expect(await preview.json()).toMatchObject({
      ok: false,
      reason: "queued",
      provider: "letterboxd",
      waitMs: 90_000,
    });
  });
});
