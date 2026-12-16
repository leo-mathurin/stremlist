import type { StremioManifest } from "@stremlist/shared/stremio.types";
import type { ProviderId } from "@stremlist/shared/providers";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import app from "../index.js";
import {
  LIST_IDS,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
} from "./helpers/account.fixture.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db, resetRpc } from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { resetR2 } from "./helpers/r2.test-utils.js";
import { readJson, stremioManifest } from "./helpers/json.js";

useMswServer();

const IMDB_USER = "ur12345678";
const META_RESOURCE = { name: "meta", types: ["movie"], idPrefixes: ["tt"] };
const STREAM_RESOURCE = {
  name: "stream",
  types: ["movie", "series"],
  idPrefixes: ["tt"],
};

async function manifest(key: string) {
  const res = await app.request(`/${key}/manifest.json`);
  expect(res.status).toBe(200);
  return readJson(res, stremioManifest);
}

function catalogIds(value: StremioManifest) {
  return value.catalogs.map((catalog) => catalog.id);
}

beforeEach(() => {
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("private manifest", () => {
  it("advertises one mixed catalog per preset without changing the types of titles", async () => {
    const account = seedAccount();
    seedList(account.id, {
      id: LIST_IDS[0],
      source_ref: IMDB_USER,
      display_mode: "mixed",
      catalog_settings: { presets: ["rated"] },
    });
    const addon = await manifest(account.id);
    expect(addon.types).toEqual(["movie", "series", "mixed"]);
    expect(addon.resources).toEqual(["catalog", META_RESOURCE]);
    expect(catalogIds(addon)).toEqual([
      `wl-${LIST_IDS[0]}-mixed`,
      `wl-${LIST_IDS[0]}-mixed--rated`,
    ]);
    expect(addon.catalogs.map((catalog) => catalog.type)).toEqual([
      "mixed",
      "mixed",
    ]);
  });

  it("has a stable ID that does not contain the Account ID", async () => {
    const account = seedAccount();
    seedList(account.id, { id: LIST_IDS[0], source_ref: IMDB_USER });

    const first = await manifest(account.id);
    const second = await manifest(account.id);

    expect(first.id).toMatch(/^com\.stremlist\.[0-9a-f]{16}$/);
    expect(first.id).toBe(second.id);
    expect(first.id).not.toContain(account.id);
    expect(first.id).not.toContain(account.id.slice(3));
    expect(JSON.stringify(first)).not.toContain(account.id);
    expect(first.behaviorHints).toEqual({
      configurable: true,
      configurationRequired: false,
    });
    expect(catalogIds(first)).toEqual([
      `wl-${LIST_IDS[0]}-movie`,
      `wl-${LIST_IDS[0]}-series`,
    ]);
  });

  it("gives two Accounts two different IDs", async () => {
    const [a, b] = [seedAccount(), seedAccount()];

    expect((await manifest(a.id)).id).not.toBe((await manifest(b.id)).id);
  });

  it("shows Connection lists", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt");
    seedList(account.id, { id: LIST_IDS[0], source_ref: IMDB_USER });
    seedList(account.id, {
      id: LIST_IDS[1],
      provider: "trakt",
      source_ref: "me/watchlist",
      position: 1,
    });

    expect(catalogIds(await manifest(account.id))).toEqual([
      `wl-${LIST_IDS[0]}-movie`,
      `wl-${LIST_IDS[0]}-series`,
      `wl-${LIST_IDS[1]}-movie`,
      `wl-${LIST_IDS[1]}-series`,
    ]);
  });

  it.each([
    ["none while Actions are off", false, true, true, false, false],
    ["none if the Provider has no Connection", true, false, true, false, false],
    ["none if the Provider has no Actions", true, true, false, false, false],
    ["none if the Provider is turned off", true, true, true, true, false],
    ["added for a connected Provider that acts", true, true, true, false, true],
  ])(
    "stream resource: %s",
    async (_label, actionsOn, connected, withActions, disabled, stream) => {
      const provider: ProviderId = withActions ? "trakt" : "senscritique";
      if (disabled) vi.stubEnv("DISABLED_PROVIDERS", provider);
      const account = seedAccount({
        ...(actionsOn ? { actions_enabled: true } : {}),
        action_providers: [provider],
      });
      if (connected) seedConnection(account.id, provider);

      expect((await manifest(account.id)).resources).toEqual([
        "catalog",
        META_RESOURCE,
        ...(stream ? [STREAM_RESOURCE] : []),
      ]);
    },
  );
});

describe("legacy manifest", () => {
  it("keeps the historic ID and hides Connection lists", async () => {
    const legacy = seedLegacyAccount(IMDB_USER, { rpdb_api_key: "rpdb" });
    seedConnection(legacy.id, "trakt");
    seedList(legacy.id, { id: LIST_IDS[0], source_ref: IMDB_USER });
    seedList(legacy.id, {
      id: LIST_IDS[1],
      provider: "trakt",
      source_ref: "me/watchlist",
      position: 1,
    });
    seedList(legacy.id, {
      id: LIST_IDS[2],
      provider: "simkl",
      source_ref: "me/plantowatch",
      position: 2,
    });

    const value = await manifest(IMDB_USER);

    expect(value.id).toBe(`com.stremlist.${IMDB_USER}`);
    expect(catalogIds(value)).toEqual([
      `wl-${LIST_IDS[0]}-movie`,
      `wl-${LIST_IDS[0]}-series`,
    ]);
    expect(value.config?.[0]).toMatchObject({
      key: "rpdbApiKey",
      default: "rpdb",
    });
    expect(JSON.stringify(value)).not.toContain(legacy.id);
  });

  it("never has a stream resource, even with Actions on", async () => {
    const legacy = seedLegacyAccount(IMDB_USER, {
      actions_enabled: true,
      action_providers: ["trakt"],
    });
    seedConnection(legacy.id, "trakt");

    expect((await manifest(IMDB_USER)).resources).not.toContainEqual(
      STREAM_RESOURCE,
    );
  });

  it("creates a legacy Account for an old install that never saved", async () => {
    const value = await manifest(IMDB_USER);

    const [account] = db.getTable("accounts");
    expect(account).toMatchObject({ legacy_imdb_user_id: IMDB_USER });
    const [list] = db.getTable("lists");
    expect(list).toMatchObject({
      account_id: account.id,
      provider: "imdb",
      source_ref: IMDB_USER,
    });
    expect(catalogIds(value)).toEqual([
      `wl-${String(list.id)}-movie`,
      `wl-${String(list.id)}-series`,
    ]);
  });

  it("asks for configuration when the internal ID of a legacy Account is used", async () => {
    const legacy = seedLegacyAccount(IMDB_USER);
    seedList(legacy.id, { id: LIST_IDS[0], source_ref: IMDB_USER });

    const value = await manifest(legacy.id);

    expect(value.behaviorHints.configurationRequired).toBe(true);
    expect(JSON.stringify(value)).not.toContain(LIST_IDS[0]);
  });
});

describe("other manifests", () => {
  it("serves the Stremio Addons verification in public and Account manifests", async () => {
    const response = await app.request("/manifest.json");
    expect(response.status).toBe(200);
    const publicManifest = await readJson(response, stremioManifest);
    const verification = publicManifest.stremioAddonsConfig;
    expect(verification).toHaveProperty("issuer", "https://stremio-addons.net");
    expect(verification).toHaveProperty("signature");

    const account = seedAccount();
    seedLegacyAccount(IMDB_USER);
    expect((await manifest(account.id)).stremioAddonsConfig).toEqual(
      verification,
    );
    expect((await manifest(IMDB_USER)).stremioAddonsConfig).toEqual(
      verification,
    );
  });

  it("asks for configuration for an unknown Account ID", async () => {
    const value = await manifest("sl_0000000000000000000000");

    expect(value.behaviorHints.configurationRequired).toBe(true);
    expect(db.getTable("accounts")).toEqual([]);
  });

  it("does not find a key that is not an Addon URL key", async () => {
    const res = await app.request("/YOUR_IMDB_ID/manifest.json");

    expect(res.status).toBe(404);
    expect(db.getTable("accounts")).toEqual([]);
  });
});
