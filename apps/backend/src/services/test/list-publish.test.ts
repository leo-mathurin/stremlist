import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  movie,
  seedAccount,
  seedList,
} from "../../test/helpers/account.fixture";
import { FakeImdb } from "../../test/helpers/imdb.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import {
  db,
  resetRpc,
  rpcCallsOf,
  rpcHandlers,
} from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { sourceListRpcs } from "../../test/helpers/supabase/source-list-rpcs";
import { r2Puts, r2Objects } from "../../test/helpers/r2.test-utils";
import { historyKey } from "../title-history";
import type { CatalogSort } from "../catalog-sort";
import { getListCatalog } from "../lists";

const DEFAULT_SORT: CatalogSort = { by: "added_at", order: "asc" };
const LIST_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE_REF = "ls123456789";
const MOVIE_1 = movie("tt0111161", { name: "The Shawshank Redemption" });

const imdb = new FakeImdb();
const server = useMswServer();

function makeList() {
  const account = seedAccount();
  seedList(account.id, {
    id: LIST_ID,
    provider: "imdb",
    source_ref: SOURCE_REF,
  });
  return {
    accountId: account.id,
    list: {
      id: LIST_ID,
      provider: "imdb" as const,
      sourceRef: SOURCE_REF,
      sources: [],
    },
  };
}

beforeEach(() => {
  db.reset();
  resetRpc();
  cache.reset();
  imdb.reset();
  server.use(imdb.handler);
});

describe("publishing a cold catalog", () => {
  it("writes public history alongside the catalog and waits for both before returning", async () => {
    const { accountId, list } = makeList();
    imdb.lists.set(SOURCE_REF, [MOVIE_1]);
    const history = historyKey(accountId, list);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const status = Promise.withResolvers<void>();
    r2Puts.before = async (key) => {
      if (key === history) {
        started.resolve();
        await gate.promise;
      }
    };
    rpcHandlers.set("record_catalog_refresh", (args) => {
      status.resolve();
      return sourceListRpcs.record_catalog_refresh(args);
    });

    let done = false;
    const pending = getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    }).then((result) => {
      done = true;
      return result;
    });
    try {
      await Promise.all([started.promise, status.promise]);
      expect(cache.get(LIST_ID)?.data.metas[0]?.id).toBe(MOVIE_1.id);
      expect(done).toBe(false);
    } finally {
      gate.resolve();
    }
    await pending;
    expect(r2Objects.has(history)).toBe(true);
    expect(db.getTable("list_sync_status")[0]?.title_count).toBe(1);
  });

  it("records status and activity separately when the grouped RPC is missing", async () => {
    const { accountId, list } = makeList();
    const account = db.getTable("accounts")[0];
    const earlier = new Date(0).toISOString();
    account.last_fetched_at = earlier;
    imdb.lists.set(SOURCE_REF, [MOVIE_1]);
    rpcHandlers.set("record_catalog_refresh", () => ({
      data: null,
      error: { code: "PGRST202", message: "Missing function" },
    }));
    const response = await getListCatalog(list, {
      accountId,
      sort: DEFAULT_SORT,
      allowConnection: false,
      policy: "catalog",
    });
    expect(response.metas).toHaveLength(1);
    expect(rpcCallsOf("record_catalog_refresh")).toHaveLength(1);
    expect(rpcCallsOf("record_list_refresh")).toHaveLength(1);
    expect(db.getTable("list_sync_status")[0].title_count).toBe(1);
    expect(db.getTable("accounts")[0].last_fetched_at).not.toBe(earlier);
  });

  it("keeps manual and prewarm refreshes awaiting status writes before returning", async () => {
    const { accountId, list } = makeList();
    imdb.lists.set(SOURCE_REF, [MOVIE_1]);

    for (const policy of ["manual", "prewarm"] as const) {
      cache.reset();
      db.getTable("list_sync_status").length = 0;

      const statusStarted = Promise.withResolvers<void>();
      const statusGate = Promise.withResolvers<void>();
      let settled = false;

      rpcHandlers.set("record_list_refresh", async (args) => {
        statusStarted.resolve();
        await statusGate.promise;
        return sourceListRpcs.record_list_refresh(args);
      });

      const pending = getListCatalog(list, {
        accountId,
        sort: DEFAULT_SORT,
        allowConnection: false,
        policy,
      }).then((result) => {
        settled = true;
        return result;
      });

      await statusStarted.promise;
      expect(settled).toBe(false);

      statusGate.resolve();
      const result = await pending;
      expect(settled).toBe(true);
      expect(result.metas.map((meta) => meta.id)).toEqual([MOVIE_1.id]);
      expect(db.getTable("list_sync_status")).toHaveLength(1);
    }
  });

  it("does not duplicate status writes across concurrent interactive catalog opens", async () => {
    const { accountId, list } = makeList();
    imdb.lists.set(SOURCE_REF, [MOVIE_1]);

    const [first, second] = await Promise.all([
      getListCatalog(list, {
        accountId,
        sort: DEFAULT_SORT,
        allowConnection: false,
        policy: "catalog",
      }),
      getListCatalog(list, {
        accountId,
        sort: DEFAULT_SORT,
        allowConnection: false,
        policy: "catalog",
      }),
    ]);

    expect(first.metas.map((meta) => meta.id)).toEqual([MOVIE_1.id]);
    expect(second.metas.map((meta) => meta.id)).toEqual([MOVIE_1.id]);

    expect(rpcCallsOf("record_catalog_refresh")).toHaveLength(1);
  });

  it("records failure status when the provider read fails", async () => {
    const { accountId, list } = makeList();
    imdb.lists.set(SOURCE_REF, "private");

    await expect(
      getListCatalog(list, {
        accountId,
        sort: DEFAULT_SORT,
        allowConnection: false,
        policy: "catalog",
      }),
    ).rejects.toThrow();

    expect(rpcCallsOf("record_list_refresh")).toEqual([
      {
        p_list_id: LIST_ID,
        p_provider: "imdb",
        p_source_ref: SOURCE_REF,
        p_failure_reason: "private",
        p_title_count: null,
      },
    ]);
  });
});
