import { http } from "msw";
import { setImmediate as nextLoopTurn } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import app from "../../index";
import {
  forgetMemoryCache,
  getCachedListMeta,
  writeCachedList,
} from "../list-cache";
import { mapList } from "../list-rows";
import { sourceCaches } from "../merged-lists";
import {
  LIST_IDS,
  movie,
  seedAccount,
  seedConnection,
  seedList,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { FakeImdb } from "../../test/helpers/imdb.test-utils";
import { metasBody, readJson } from "../../test/helpers/json";
import { cache } from "../../test/helpers/list-cache.test-utils";
import {
  callRpc,
  db,
  resetRpc,
  rpcHandlers,
} from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { r2Unreadable, resetR2 } from "../../test/helpers/r2.test-utils";
import { listRow } from "../../test/helpers/rows";
import { rpcError } from "../../test/helpers/supabase/rpc";
import { FakeTrakt, useTraktApp } from "../../test/helpers/trakt.test-utils";

const server = useMswServer();
useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();

const OLD = movie("tt0111161", { name: "Old" });
const NEW = movie("tt0068646", { name: "New" });
const IMDB = { provider: "imdb", sourceRef: "ur12345678" };
const TRAKT = { provider: "trakt", sourceRef: "me/watchlist" };
const RPC = "stremio_account_context";
const [LIST_ID, OTHER_LIST_ID] = LIST_IDS;

const UNKNOWN_ACCOUNT_ID = `sl_${"0".repeat(22)}`;

const CONTEXT_ANSWER = "context answer";

const events: string[] = [];
let beforeRead: (() => Promise<void>) | undefined;

function manifestOf(cacheKey: string) {
  return `watchlists/${cacheKey}/manifest.json`;
}

function open(accountId: string, listId: string = LIST_ID) {
  return app.request(`/${accountId}/catalog/movie/wl-${listId}-movie.json`);
}

async function titlesOf(response: Response | Promise<Response>) {
  return (await readJson(await response, metasBody)).metas.map(({ id }) => id);
}

function seedImdbList() {
  const account = seedAccount({ actions_enabled: true });
  seedList(account.id, { id: LIST_ID, source_ref: IMDB.sourceRef });
  cache.seed(LIST_ID, [OLD], new Date(), IMDB);
  return account;
}

/** Loads the context, then lets its 1.5 s hold end: the next request validates it. */
async function warmContext(accountId: string) {
  expect(await titlesOf(open(accountId))).toEqual([OLD.id]);
  vi.setSystemTime(Date.now() + 1_500);
  forgetMemoryCache();
  events.length = 0;
}

function holdContext() {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  rpcHandlers.set(RPC, async (args) => {
    rpcHandlers.delete(RPC);
    started.resolve();
    await gate.promise;
    events.push(CONTEXT_ANSWER);
    return callRpc(RPC, args);
  });
  return { started: started.promise, release: gate.resolve };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  useTraktApp();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  imdb.reset();
  trakt.reset();
  events.length = 0;
  beforeRead = undefined;
  server.use(
    http.get("*/watchlists/*", async ({ request }) => {
      const path = new URL(request.url).pathname;
      events.push(path.slice(path.indexOf("watchlists/")));
      await beforeRead?.();
    }),
    imdb.handler,
    trakt.handler,
  );
});

describe("manifest prefetch of a catalog request", () => {
  it("reads the manifest once, while the held context is validated, and the catalog after", async () => {
    const account = seedImdbList();
    await warmContext(account.id);
    const context = holdContext();

    const response = open(account.id);
    await vi.waitFor(() => {
      expect(events).toEqual([manifestOf(LIST_ID)]);
    });
    await getCachedListMeta(LIST_ID, IMDB);

    context.release();
    expect(await titlesOf(response)).toEqual([OLD.id]);
    expect(events).toEqual([
      manifestOf(LIST_ID),
      CONTEXT_ANSWER,
      expect.stringContaining("/generations/"),
    ]);
  });

  it("reads every manifest of a merged list once", async () => {
    const account = seedAccount({ actions_enabled: true });
    const row = seedList(account.id, {
      id: LIST_ID,
      source_ref: IMDB.sourceRef,
      merged_sources: [{ provider: "imdb", source_ref: "ur87654321" }],
    });
    const list = mapList(listRow.parse(row));
    if (!list) throw new Error("expected a list");
    const caches = sourceCaches(list);
    expect(caches).toHaveLength(2);
    for (const { cacheKey, source } of caches) {
      cache.seed(cacheKey, [OLD], new Date(), source);
    }
    await warmContext(account.id);
    const context = holdContext();

    const response = open(account.id);
    const manifests = caches.map(({ cacheKey }) => manifestOf(cacheKey)).sort();
    await vi.waitFor(() => {
      expect(events.toSorted()).toEqual(manifests);
    });
    context.release();
    expect(await titlesOf(response)).toEqual([OLD.id]);
    expect(events.filter((key) => key.endsWith("manifest.json"))).toHaveLength(
      2,
    );
  });

  it("reads nothing when the manifest and catalog are in memory", async () => {
    const account = seedImdbList();
    await warmContext(account.id);
    await open(account.id);
    events.length = 0;

    expect(await titlesOf(open(account.id))).toEqual([OLD.id]);
    expect(events).toEqual([]);
  });

  it.each(["unknown account", "account not held", "list not held"] as const)(
    "reads nothing before the context answers: %s",
    async (kind) => {
      const account = seedImdbList();
      if (kind === "list not held") await warmContext(account.id);
      const context = holdContext();

      const response = open(
        kind === "unknown account" ? UNKNOWN_ACCOUNT_ID : account.id,
        kind === "list not held" ? OTHER_LIST_ID : LIST_ID,
      );
      await context.started;
      context.release();
      expect(await titlesOf(response)).toEqual(
        kind === "account not held" ? [OLD.id] : [],
      );
      expect(events).toEqual(
        kind === "account not held"
          ? [
              CONTEXT_ANSWER,
              manifestOf(LIST_ID),
              expect.stringContaining("/generations/"),
            ]
          : [CONTEXT_ANSWER],
      );
    },
  );

  it("serves no private title when the connection goes away during the prefetch", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt");
    seedList(account.id, {
      id: LIST_ID,
      provider: "trakt",
      source_ref: TRAKT.sourceRef,
    });
    cache.seed(LIST_ID, [OLD], new Date(), TRAKT);
    await warmContext(account.id);
    const context = holdContext();

    const response = open(account.id);
    await vi.waitFor(() => {
      expect(events).toEqual([manifestOf(LIST_ID)]);
    });
    db.getTable("connections").splice(0);
    context.release();

    expect(await titlesOf(response)).not.toContain(OLD.id);
  });

  it("serves the new source when the list is edited during the prefetch", async () => {
    const account = seedImdbList();
    await warmContext(account.id);
    imdb.lists.set("ls1234567", [NEW]);
    const context = holdContext();

    const response = open(account.id);
    await vi.waitFor(() => {
      expect(events).toEqual([manifestOf(LIST_ID)]);
    });
    db.getTable("lists")[0].source_ref = "ls1234567";
    context.release();

    expect(await titlesOf(response)).toEqual([NEW.id]);
  });

  it("serves the catalog published while the prefetch runs", async () => {
    const account = seedImdbList();
    await warmContext(account.id);
    const context = holdContext();
    const answer = Promise.withResolvers<void>();
    beforeRead = () => {
      beforeRead = undefined;
      return answer.promise;
    };

    const response = open(account.id);
    await vi.waitFor(() => {
      expect(events).toEqual([manifestOf(LIST_ID)]);
    });
    await writeCachedList(LIST_ID, { metas: [NEW] }, new Date(), IMDB);
    context.release();
    expect(await titlesOf(response)).toEqual([NEW.id]);
    answer.resolve();
  });

  it("handles a failed prefetch when the context fails too", async () => {
    const account = seedImdbList();
    await warmContext(account.id);
    r2Unreadable.add(manifestOf(LIST_ID));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      rpcHandlers.set(RPC, async () => {
        await vi.waitFor(() => {
          expect(events).toEqual([manifestOf(LIST_ID)]);
        });
        await getCachedListMeta(LIST_ID, IMDB);
        return rpcError("db timeout");
      });
      expect((await open(account.id)).status).toBe(500);
      await nextLoopTurn();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
