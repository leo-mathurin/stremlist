import type { ProviderId } from "@stremlist/shared/providers";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import app from "../index.js";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import {
  StremioNotLinkedError,
  updateStremio,
} from "../services/stremio-link.js";
import {
  OWNER,
  getConfig,
  postConfig,
  postJson,
  resetConfigTest,
} from "./helpers/config-api.js";
import {
  LIST_IDS,
  movie,
  seedAccount,
  seedConnection,
  seedLegacyAccount,
  seedList,
  useTestEncryptionKey,
} from "./helpers/account.fixture.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import { cinemetaWithoutTitles, FakeImdb } from "./helpers/imdb.test-utils.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db, postgrestRequests, rpcHandlers } from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { rpcError } from "./helpers/supabase/rpc.js";
import {
  configBody,
  mustString,
  readJson,
  stremioManifest,
  unchanged,
} from "./helpers/json.js";

const server = useMswServer();
useBackgroundTasks();
const imdb = new FakeImdb();

const SESSION = "stremio-session-key";
const EMAIL = "member@example.com";
const ORIGIN = "http://localhost";

interface Addon {
  transportUrl: string;
  transportName?: string;
  manifest: { id: string; name?: string; catalogs?: { name: string }[] };
  flags?: object;
}

const addon = z
  .object({
    transportUrl: z.string(),
    transportName: z.string().optional(),
    manifest: z
      .object({
        id: z.string(),
        name: z.string().optional(),
        catalogs: z.array(z.object({ name: z.string() }).loose()).optional(),
      })
      .loose(),
    flags: z.record(z.string(), z.unknown()).optional(),
  })
  .loose() satisfies z.ZodType<Addon>;

const apiRequest = z
  .object({
    authKey: z.string(),
    addons: z.array(unchanged(addon)).optional(),
  })
  .loose();

const cinemeta: Addon = {
  transportUrl: "https://v3-cinemeta.strem.io/manifest.json",
  manifest: { id: "com.linvo.cinemeta", name: "Cinemeta" },
  flags: { official: true, protected: true },
};

function fakeStremio(collection: Addon[]) {
  const stremio = {
    collection: structuredClone(collection),
    approved: false,
    failure: null as "down" | "signed-out" | null,
    calls: [] as string[],
    meanwhile: () => {},
    hold: null as Promise<void> | null,
    held: Promise.withResolvers<void>(),
  };
  server.use(
    http.get("https://link.stremio.com/api/v2/:method", ({ params }) => {
      const method = String(params.method);
      stremio.calls.push(method);
      if (method === "create") {
        return HttpResponse.json({
          result: { code: "AB12", link: "https://link.stremio.com/AB12" },
        });
      }
      return HttpResponse.json(
        stremio.approved
          ? { result: { authKey: SESSION } }
          : { error: { code: 101, message: "Invalid or expired token" } },
      );
    }),
    http.post(
      "https://api.strem.io/api/:method",
      async ({ request, params }) => {
        if (stremio.hold) {
          const hold = stremio.hold;
          stremio.hold = null;
          stremio.held.resolve();
          await hold;
        }
        const method = String(params.method);
        stremio.calls.push(method);
        stremio.meanwhile();
        if (stremio.failure === "down") return HttpResponse.error();
        const body = apiRequest.parse(await request.json());
        if (stremio.failure === "signed-out" || body.authKey !== SESSION) {
          return HttpResponse.json({
            error: { code: 1, message: "Session does not exist" },
          });
        }
        if (method === "getUser")
          return HttpResponse.json({ result: { email: EMAIL } });
        if (method === "addonCollectionGet") {
          return HttpResponse.json({ result: { addons: stremio.collection } });
        }
        if (method === "addonCollectionSet") {
          stremio.collection = structuredClone(body.addons ?? []);
          return HttpResponse.json({ result: { success: true } });
        }
        throw new Error(`Unexpected Stremio call ${method}`);
      },
    ),
  );
  return stremio;
}

let accountId = "";

function refusedUpdateClaim() {
  const refused = Promise.withResolvers<unknown>();
  const claim = new URL(
    "/rest/v1/rpc/claim_stremio_update",
    process.env.SUPABASE_URL,
  ).href;
  const answered = ({
    request,
    response,
  }: {
    request: Request;
    response: Response;
  }) => {
    if (request.url !== claim) return;
    server.events.removeListener("response:mocked", answered);
    response.clone().json().then(refused.resolve, refused.reject);
  };
  server.events.on("response:mocked", answered);
  return refused.promise;
}

function addonUrl() {
  return `${ORIGIN}/${accountId}/manifest.json`;
}

async function installed() {
  const res = await app.request(`/${accountId}/manifest.json`);
  return {
    transportUrl: addonUrl(),
    transportName: "http",
    manifest: await readJson(res, unchanged(stremioManifest)),
    flags: {},
  };
}

async function startLink(account = accountId) {
  const res = await postJson(`/${account}/stremio/link`, {});
  return readJson(res, z.object({ link: z.string(), token: z.string() }));
}

function confirmLink(token: string, account = accountId) {
  return postJson(`/${account}/stremio/link/confirm`, { token });
}

async function seedStremioLink() {
  const stremio = fakeStremio([]);
  const { token } = await startLink();
  stremio.approved = true;
  await confirmLink(token);
  server.resetHandlers();
  server.use(imdb.handler, cinemetaWithoutTitles);
}

beforeEach(() => {
  resetConfigTest();
  imdb.reset();
  server.events.removeAllListeners("response:mocked");
  server.use(imdb.handler, cinemetaWithoutTitles);
  useTestEncryptionKey();
  accountId = seedAccount().id;
  seedList(accountId, {
    id: LIST_IDS[0],
    source_ref: OWNER,
    catalog_title: "Watchlist",
  });
});

describe("linking a Stremio account", () => {
  it("keeps the session key encrypted on the server and shows only the email", async () => {
    const stremio = fakeStremio([]);
    const start = await startLink();
    expect(start.link).toBe("https://link.stremio.com/AB12");

    const waiting = await confirmLink(start.token);
    expect(await waiting.json()).toEqual({ stremio: null });
    expect(db.getTable("stremio_connections")).toHaveLength(0);

    stremio.approved = true;
    const linked = await confirmLink(start.token);
    expect(await linked.json()).toEqual({ stremio: { email: EMAIL } });

    const [row] = db.getTable("stremio_connections");
    expect(row.auth_key).not.toContain(SESSION);
    expect(decryptSecret(mustString(row.auth_key, "auth_key"))).toBe(SESSION);

    const config = await getConfig(accountId);
    const body = await readJson(config, configBody);
    expect(body.stremio).toEqual({ email: EMAIL });
    expect(JSON.stringify(body)).not.toContain(SESSION);
  });

  it("links only the Account that asked for the code", async () => {
    const stremio = fakeStremio([]);
    const { token } = await startLink();
    stremio.approved = true;
    const other = seedAccount().id;
    const res = await confirmLink(token, other);
    expect(res.status).toBe(410);
    expect(db.getTable("stremio_connections")).toHaveLength(0);
    const forged = await confirmLink(
      `AB12.${Date.now() + 60_000}.${"A".repeat(43)}`,
    );
    expect(forged.status).toBe(410);
    expect(stremio.calls).toEqual(["create"]);
  });

  it("stops asking about a code after ten minutes", async () => {
    const stremio = fakeStremio([]);
    const { token } = await startLink();
    stremio.approved = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const res = await confirmLink(token);
    vi.useRealTimers();
    expect(res.status).toBe(410);
    expect(db.getTable("stremio_connections")).toHaveLength(0);
  });

  it("is refused through a Legacy alias", async () => {
    fakeStremio([]);
    const res = await postJson(`/${OWNER}/stremio/link`, {});
    expect(res.status).toBe(400);
    const config = await getConfig(OWNER);
    expect((await readJson(config, configBody)).stremio).toBeNull();
  });

  it("replaces the previous link", async () => {
    await seedStremioLink();
    await seedStremioLink();
    expect(db.getTable("stremio_connections")).toHaveLength(1);
  });
});

describe("updating the installed Stremlist", () => {
  beforeEach(seedStremioLink);

  function update() {
    return postJson(`/${accountId}/stremio/update`, {});
  }

  it("writes the manifest of the last save and keeps the other addons", async () => {
    const before = await installed();
    const stremio = fakeStremio([cinemeta, before]);
    await postConfig(accountId, {
      lists: [
        {
          id: LIST_IDS[0],
          sourceRef: OWNER,
          catalogTitle: "Renamed",
          sortOption: "added_at-asc",
        },
      ],
    });

    const res = await update();
    expect(await res.json()).toEqual({ result: "updated" });
    const after = await installed();
    expect(after.manifest).not.toEqual(before.manifest);
    expect(stremio.collection).toEqual([cinemeta, after]);
    expect(stremio.calls).not.toContain("logout");
  });

  it("writes nothing when Stremio already has it", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    expect(await (await update()).json()).toEqual({ result: "unchanged" });
    expect(stremio.calls).not.toContain("addonCollectionSet");
  });

  it("reports a removed Stremlist, and adds it back only on request", async () => {
    const stremio = fakeStremio([cinemeta]);
    expect(await (await update()).json()).toEqual({ result: "missing" });
    expect(stremio.collection).toEqual([cinemeta]);

    const res = await postJson(`/${accountId}/stremio/install`, {});
    expect(await res.json()).toEqual({ result: "updated" });
    expect(stremio.collection).toEqual([cinemeta, await installed()]);
  });

  it("runs one update at a time, so the last save reaches Stremio", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    let release = () => {};
    stremio.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rename = (catalogTitle: string) =>
      postConfig(accountId, {
        lists: [
          {
            id: LIST_IDS[0],
            sourceRef: OWNER,
            catalogTitle,
            sortOption: "added_at-asc",
          },
        ],
      });

    await rename("First");
    const first = update();
    let second: ReturnType<typeof update>;
    try {
      await stremio.held.promise;
      await rename("Second");
      const refused = refusedUpdateClaim();
      second = update();
      expect(await refused).toBe("busy");
    } finally {
      release();
    }

    const results = await Promise.all(
      (await Promise.all([first, second])).map((res) => res.json()),
    );
    expect(results).toEqual([{ result: "updated" }, { result: "updated" }]);
    expect(stremio.collection).toEqual([cinemeta, await installed()]);
    expect(JSON.stringify(stremio.collection[1].manifest.catalogs)).toContain(
      "Second",
    );
  });

  it("builds the manifest from the settings saved while it waited", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    let release = () => {};
    stremio.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = update();
    let second: ReturnType<typeof update>;
    try {
      await stremio.held.promise;
      const refused = refusedUpdateClaim();
      second = update();
      expect(await refused).toBe("busy");
      for (const row of db.getTable("accounts")) {
        if (row.id === accountId) row.new_titles_catalog = true;
      }
    } finally {
      release();
    }

    await Promise.all([first, second]);
    expect(stremio.collection).toEqual([cinemeta, await installed()]);
    expect(JSON.stringify(stremio.collection[1].manifest.catalogs)).toContain(
      "New titles",
    );
  });

  it("disconnecting waits for a running update", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    let release = () => {};
    stremio.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = update();
    let disconnect: ReturnType<typeof app.request>;
    try {
      await stremio.held.promise;
      const refused = refusedUpdateClaim();
      disconnect = app.request(`/${accountId}/stremio`, {
        method: "DELETE",
      });
      expect(await refused).toBe("busy");
      expect(db.getTable("stremio_connections")).toHaveLength(1);
    } finally {
      release();
    }

    expect((await disconnect).status).toBe(200);
    expect((await running).status).toBe(200);
    expect(db.getTable("stremio_connections")).toHaveLength(0);
  });

  it("disconnects even when an update holds the lease too long", async () => {
    fakeStremio([cinemeta]);
    for (const row of db.getTable("stremio_connections")) {
      row.update_locked_until = "2100-01-01T00:00:00.000Z";
    }
    vi.useFakeTimers();
    const disconnect = app.request(`/${accountId}/stremio`, {
      method: "DELETE",
    });
    await vi.advanceTimersByTimeAsync(26_000);
    const res = await disconnect;
    vi.useRealTimers();
    expect(res.status).toBe(200);
    expect(db.getTable("stremio_connections")).toHaveLength(0);
  });

  it("keeps the link when Stremio does not answer", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    stremio.failure = "down";
    const res = await update();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ reason: "unavailable" });
    expect(db.getTable("stremio_connections")).toHaveLength(1);
  });

  it("forgets a signed-out session", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    stremio.failure = "signed-out";
    const res = await update();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ reason: "signed-out" });
    expect(db.getTable("stremio_connections")).toHaveLength(0);
    expect(
      (await readJson(await getConfig(accountId), configBody)).stremio,
    ).toBeNull();
  });

  it("keeps a link made while the refused key was in use", async () => {
    const stremio = fakeStremio([cinemeta, await installed()]);
    stremio.failure = "signed-out";
    stremio.meanwhile = () => {
      db.getTable("stremio_connections")[0].auth_key = encryptSecret("new");
    };
    await update();
    expect(db.getTable("stremio_connections")).toHaveLength(1);
  });

  it("disconnecting forgets the key without a Stremio logout", async () => {
    const stremio = fakeStremio([cinemeta]);
    const res = await app.request(`/${accountId}/stremio`, {
      method: "DELETE",
    });
    expect(res.status).toBe(200);
    expect(db.getTable("stremio_connections")).toHaveLength(0);
    expect(stremio.calls).toEqual([]);

    const again = await update();
    expect(await again.json()).toEqual({ reason: "signed-out" });
  });

  describe("with private Lists", () => {
    interface Source {
      provider: ProviderId;
      sourceRef: string;
    }
    const TRAKT: Source = { provider: "trakt", sourceRef: "me/watchlist" };
    const MDBLIST: Source = { provider: "mdblist", sourceRef: "me/watchlist" };
    const PLEX: Source = {
      provider: "plex",
      sourceRef: "users/leo/lists/plex-1",
    };
    const TITLE = movie("tt0111161", { genres: ["Drama"] });

    const PLEX_LIST_ID = "44444444-4444-4444-8444-444444444444";
    const PRIVATE_LISTS = [
      { id: LIST_IDS[1], source: TRAKT },
      { id: LIST_IDS[2], source: MDBLIST },
      { id: PLEX_LIST_ID, source: PLEX },
    ];

    function seedPrivateLists() {
      for (const [index, { id, source }] of PRIVATE_LISTS.entries()) {
        seedConnection(accountId, source.provider);
        seedList(accountId, {
          id,
          provider: source.provider,
          source_ref: source.sourceRef,
          position: index + 1,
        });
        cache.seed(id, [TITLE], new Date(), source);
      }
    }

    function setAccount(values: Record<string, unknown>) {
      for (const row of db.getTable("accounts")) {
        if (row.id === accountId) Object.assign(row, values);
      }
    }

    function genresOf(addon: Addon, listId: string) {
      const catalogs = z
        .array(
          z.object({
            id: z.string(),
            extra: z.array(
              z.object({
                name: z.string(),
                options: z.array(z.string()).optional(),
              }),
            ),
          }),
        )
        .parse(addon.manifest.catalogs);
      return catalogs
        .find((catalog) => catalog.id === `wl-${listId}-movie`)
        ?.extra.find((extra) => extra.name === "genre")?.options;
    }

    beforeEach(() => {
      setAccount({ actions_enabled: true, action_providers: ["trakt"] });
      seedPrivateLists();
    });

    it("reads the Account once, and installs what /manifest.json serves", async () => {
      db.insert("watch_tracking", { account_id: accountId });
      const served = await installed();
      const stremio = fakeStremio([
        { ...served, manifest: { ...served.manifest, name: "Old" } },
      ]);
      postgrestRequests.length = 0;

      expect(await (await update()).json()).toEqual({ result: "updated" });

      expect(stremio.collection).toEqual([served]);
      expect(postgrestRequests.map(({ rpc, table }) => rpc ?? table)).toEqual([
        "accounts",
        "claim_stremio_update",
        "stremio_connections",
        "stremio_account_context",
        "list_sync_status",
        "release_stremio_update",
      ]);
      expect(JSON.stringify(served.manifest)).toContain('"stream"');
      for (const { id } of PRIVATE_LISTS) {
        expect(genresOf(served, id)).toContain("Drama");
      }
    });

    it("keeps the installed manifest when the Connections cannot be read", async () => {
      const before = await installed();
      const stremio = fakeStremio([cinemeta, before]);
      db.unavailableTables.add("connections");
      rpcHandlers.set("stremio_account_context", () =>
        rpcError("connections is unavailable"),
      );

      const res = await update();

      expect(stremio.collection).toEqual([cinemeta, before]);
      expect(stremio.calls).not.toContain("addonCollectionSet");
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ reason: "unavailable" });
      expect(db.getTable("stremio_connections")).toHaveLength(1);
    });

    it("does not show the genres of a Plex list that lost its access", async () => {
      db.insert("list_sync_status", {
        list_id: PLEX_LIST_ID,
        provider: PLEX.provider,
        source_ref: PLEX.sourceRef,
        access_denied_at: new Date(Date.now() + 1_000).toISOString(),
      });
      const stremio = fakeStremio([
        { transportUrl: addonUrl(), manifest: { id: "old" } },
      ]);

      expect(await (await update()).json()).toEqual({ result: "updated" });

      const [addon] = stremio.collection;
      expect(genresOf(addon, LIST_IDS[1])).toContain("Drama");
      expect(genresOf(addon, PLEX_LIST_ID) ?? []).not.toContain("Drama");
    });
  });

  it("refuses the internal ID of an Account with a Legacy alias", async () => {
    const legacy = seedLegacyAccount("ur87654321").id;
    db.insert("stremio_connections", {
      account_id: legacy,
      auth_key: encryptSecret(SESSION),
    });
    const stremio = fakeStremio([cinemeta]);

    await expect(
      updateStremio(legacy, `${ORIGIN}/${legacy}/manifest.json`),
    ).rejects.toBeInstanceOf(StremioNotLinkedError);
    expect(stremio.calls).toEqual([]);
  });
});
