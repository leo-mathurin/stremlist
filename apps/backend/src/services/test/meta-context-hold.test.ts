import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import app from "../../index.js";
import {
  LIST_IDS,
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "../../test/helpers/account.fixture.js";
import { metaBody, readJson } from "../../test/helpers/json.js";
import { cache } from "../../test/helpers/list-cache.test-utils.js";
import { db, resetRpc, rpcCalls } from "../../test/helpers/mock-supabase.js";
import { useMswServer } from "../../test/helpers/msw.test-utils.js";
import { resetR2 } from "../../test/helpers/r2.test-utils.js";
import { invalidateAccountContext } from "../account-context.js";

useMswServer();

const START = Date.parse("2026-12-25T12:00:00.000Z");
const LEGACY_KEY = "ur88888888";
const SHAWSHANK = movie("tt0111161", { name: "The Shawshank Redemption" });
const GODFATHER = movie("tt0068646", { name: "The Godfather" });

const at = (ms: number) => vi.setSystemTime(START + ms);

const contextReads = () =>
  rpcCalls.filter((call) => call.name === "stremio_account_context").length;

async function readMeta(key: string, id = SHAWSHANK.id) {
  const res = await app.request(`/${key}/meta/movie/${id}.json`);
  return {
    id: (await readJson(res, metaBody)).meta?.id ?? null,
    stored: res.headers.has("Vercel-CDN-Cache-Control"),
  };
}

function seedPublicList(accountId: string) {
  seedList(accountId, { id: LIST_IDS[0], source_ref: "ur12345678" });
  cache.seed(LIST_IDS[0], [SHAWSHANK], new Date(START), {
    provider: "imdb",
    sourceRef: "ur12345678",
  });
}

function seedPrivateList(accountId: string) {
  seedList(accountId, {
    id: LIST_IDS[1],
    provider: "trakt",
    source_ref: "me/watchlist",
    position: 1,
  });
  cache.seed(LIST_IDS[1], [GODFATHER], new Date(START), {
    provider: "trakt",
    sourceRef: "me/watchlist",
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  rpcCalls.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("/meta holds the context of a public Account for 15 s", () => {
  it("answers a burst of titles with one context read, then reads again", async () => {
    const { id } = seedAccount();
    seedPublicList(id);

    await readMeta(id);
    at(14_999);
    expect(await readMeta(id)).toEqual({ id: SHAWSHANK.id, stored: true });
    expect(contextReads()).toBe(1);

    at(15_000);
    await readMeta(id);
    expect(contextReads()).toBe(2);
  });

  it("does not lengthen the 1.5 s of /catalog", async () => {
    const { id } = seedAccount();
    seedPublicList(id);
    const readCatalog = () =>
      app.request(`/${id}/catalog/movie/wl-${LIST_IDS[0]}-movie.json`);

    await readMeta(id);
    at(1_400);
    await readCatalog();
    expect(contextReads()).toBe(1);

    at(1_600);
    await readMeta(id);
    expect(contextReads()).toBe(1);
    await readCatalog();
    expect(contextReads()).toBe(2);
  });

  it.each<[string, () => string]>([
    [
      "connected",
      () => {
        const { id } = seedAccount();
        seedConnection(id, "trakt");
        return id;
      },
    ],
    [
      "tracked",
      () => {
        const { id } = seedAccount();
        db.getTable("watch_tracking").push({ account_id: id });
        return id;
      },
    ],
    ["Actions", () => seedAccount({ actions_enabled: true }).id],
    [
      "private-list",
      () => {
        const { id } = seedAccount();
        seedPrivateList(id);
        return id;
      },
    ],
    ["RPDB", () => seedAccount({ rpdb_api_key: "secret-rpdb" }).id],
  ])(
    "holds the context of a %s Account for less than 1.6 s",
    async (_label, seed) => {
      const id = seed();

      await readMeta(id);
      at(1_600);
      await readMeta(id);

      expect(contextReads()).toBe(2);
    },
  );

  it.each([
    ["its private Addon URL", () => seedAccount().id],
    ["a Legacy alias", () => LEGACY_KEY],
  ])(
    "drops the held context on a mutation, through %s",
    async (_label, seed) => {
      const key = seed();
      const id = key === LEGACY_KEY ? seedLegacyAccount(LEGACY_KEY).id : key;
      seedPublicList(id);

      await readMeta(key);
      at(5_000);
      invalidateAccountContext(id);
      await readMeta(key);

      expect(contextReads()).toBe(2);
    },
  );
});

describe("a held context after a save on another instance", () => {
  it("returns no private Title", async () => {
    const { id } = seedAccount();
    seedPublicList(id);
    await readMeta(id);

    seedConnection(id, "trakt");
    seedPrivateList(id);
    at(5_000);

    expect(await readMeta(id, GODFATHER.id)).toEqual({
      id: null,
      stored: false,
    });
    expect(contextReads()).toBe(1);
  });

  it("does not let the CDN store a title that is not found", async () => {
    const { id } = seedAccount();
    seedPublicList(id);
    expect(await readMeta(id, GODFATHER.id)).toEqual({
      id: null,
      stored: true,
    });

    at(5_000);
    expect(await readMeta(id, GODFATHER.id)).toEqual({
      id: null,
      stored: false,
    });
  });

  it("does not let the CDN store the empty answer of the Stremio language", async () => {
    const { id } = seedAccount({ metadata_language: "stremio" });
    expect(await readMeta(id)).toEqual({ id: null, stored: true });

    at(5_000);
    expect(await readMeta(id)).toEqual({ id: null, stored: false });
  });
});
