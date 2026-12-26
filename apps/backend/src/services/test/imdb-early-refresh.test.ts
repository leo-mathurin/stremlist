import { beforeEach, describe, expect, it } from "vite-plus/test";
import app from "../../index";
import {
  movie,
  seedAccount,
  seedList,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { FakeImdb } from "../../test/helpers/imdb.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { resetR2 } from "../../test/helpers/r2.test-utils";
import { resetImdbStaleRefreshState } from "../imdb-stale-refresh";
import {
  forgetMemoryCache,
  getCachedList,
  writeCachedList,
} from "../list-cache";
import { clearPublicSourceReads } from "../public-source-reads";

const imdb = new FakeImdb();
const server = useMswServer();
const background = useBackgroundTasks();

const OLD = movie("tt0111161", { name: "Old" });
const NEW = movie("tt0068646", { name: "New" });
const HOUR = 60 * 60_000;

async function seedCached(accountId: string, sourceRef: string, ageMs: number) {
  const { id } = seedList(accountId, {
    provider: "imdb",
    source_ref: sourceRef,
  });
  const source = { provider: "imdb" as const, sourceRef };
  await writeCachedList(
    id,
    { metas: [OLD] },
    new Date(Date.now() - ageMs),
    source,
  );
  imdb.lists.set(sourceRef, [OLD, NEW]);
  return {
    titles: async () =>
      (await getCachedList(id, source))?.data.metas.map((meta) => meta.id),
    open: () => app.request(`/${accountId}/catalog/movie/wl-${id}-movie.json`),
  };
}

beforeEach(() => {
  db.reset();
  resetRpc();
  resetR2();
  forgetMemoryCache();
  clearPublicSourceReads();
  resetImdbStaleRefreshState();
  imdb.reset();
  server.use(imdb.handler);
});

describe("early refresh of expired IMDb lists", () => {
  it("starts when Stremio loads the manifest, so the opening has no IMDb check", async () => {
    const account = seedAccount();
    const list = await seedCached(account.id, "ls9600001", HOUR);
    forgetMemoryCache();

    expect((await app.request(`/${account.id}/manifest.json`)).status).toBe(
      200,
    );
    await background.settle();
    expect(await list.titles()).toEqual([OLD.id, NEW.id]);

    imdb.requests.length = 0;
    expect((await list.open()).status).toBe(200);
    expect(imdb.requests).toEqual([]);
  });

  it("refreshes the other expired lists when one is opened", async () => {
    const account = seedAccount();
    const opened = await seedCached(account.id, "ls9600001", HOUR);
    const other = await seedCached(account.id, "ls9600002", HOUR);
    forgetMemoryCache();

    await opened.open();
    await background.settle();
    expect(await other.titles()).toEqual([OLD.id, NEW.id]);
    expect(imdb.requestsOf("ListPage")).toHaveLength(2);
  });

  it("leaves fresh lists and lists that are too old alone", async () => {
    const account = seedAccount();
    await seedCached(account.id, "ls9600001", 0);
    await seedCached(account.id, "ls9600002", 8 * 24 * HOUR);
    forgetMemoryCache();

    await app.request(`/${account.id}/manifest.json`);
    await background.settle();
    expect(imdb.requests).toEqual([]);
  });

  it("removes the copy of a list that became private", async () => {
    const account = seedAccount();
    const list = await seedCached(account.id, "ls9600001", HOUR);
    imdb.lists.set("ls9600001", "private");
    forgetMemoryCache();

    await app.request(`/${account.id}/manifest.json`);
    await background.settle();
    expect(await list.titles()).toBeUndefined();
  });

  it("keeps the copy and the manifest when IMDb fails", async () => {
    const account = seedAccount();
    const list = await seedCached(account.id, "ls9600001", HOUR);
    imdb.fail("ListPage");
    forgetMemoryCache();

    expect((await app.request(`/${account.id}/manifest.json`)).status).toBe(
      200,
    );
    await background.settle();
    expect(await list.titles()).toEqual([OLD.id]);
  });

  it("finds an expired list after more than 6 fresh ones", async () => {
    const account = seedAccount();
    for (let index = 0; index < 7; index++)
      await seedCached(account.id, `ls960002${index}`, 0);
    const last = await seedCached(account.id, "ls9600030", HOUR);
    forgetMemoryCache();

    await app.request(`/${account.id}/manifest.json`);
    await background.settle();
    expect(await last.titles()).toEqual([OLD.id, NEW.id]);
    expect(imdb.requestsOf("ListPage")).toHaveLength(1);
  });

  it("refreshes at most 6 lists for one request", async () => {
    const account = seedAccount();
    for (let index = 0; index < 8; index++)
      await seedCached(account.id, `ls960001${index}`, HOUR);
    forgetMemoryCache();

    await app.request(`/${account.id}/manifest.json`);
    await background.settle();
    expect(imdb.requestsOf("ListPage")).toHaveLength(6);
  });
});
