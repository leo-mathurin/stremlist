import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import app from "../../index";
import {
  LIST_IDS,
  movie,
  seedAccount,
  seedList,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { FakeImdb } from "../../test/helpers/imdb.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc, rpcCallsOf } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { r2Puts, resetR2, r2Objects } from "../../test/helpers/r2.test-utils";
import { resetTranslationMemory } from "../../titles/title-translations";
import {
  deleteCachedList,
  forgetMemoryCache,
  getCachedList,
  writeCachedList,
} from "../list-cache";
import { getAccountLists } from "../accounts";
import { getListSyncStatuses } from "../sync-status";
import { historyKey } from "../title-history";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const ref = "ls1256789";
const listId = LIST_IDS[0];
const film = movie("tt0111161");
const show = movie("tt0068646", { type: "series" });
const source = { provider: "imdb", sourceRef: ref } as const;
beforeEach(() => {
  resetR2();
  db.reset();
  resetRpc();
  cache.reset();
  imdb.reset();
  imdb.lists.set(ref, [film, show]);
  server.use(imdb.handler);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetTranslationMemory();
});

function fixture(newTitles = false, localized = false) {
  const account = seedAccount({
    new_titles_catalog: newTitles,
    metadata_language: localized ? "fr-FR" : "en-US",
  });
  seedList(account.id, {
    id: listId,
    source_ref: ref,
    sort_option: "added_at-asc",
  });
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  r2Puts.before = async (key) => {
    if (key.includes("/generations/")) {
      started.resolve();
      await gate.promise;
    }
  };
  return {
    account,
    started: started.promise,
    release: () => gate.resolve(),
    open: (type = "movie", extra = "") =>
      app.request(
        `/${account.id}/catalog/${type}/wl-${listId}-${type}${extra}.json`,
      ),
  };
}

it("returns both types before publication and keeps the detail, status and history consistent", async () => {
  const { account, open, release } = fixture();
  const lists = await getAccountLists(account.id);
  let ready = false;
  try {
    const [a, b] = await Promise.all([open(), open("series")]);
    expect(await a.json()).toMatchObject({ metas: [{ id: film.id }] });
    expect(await b.json()).toMatchObject({ metas: [{ id: show.id }] });
    const detail = await app.request(
      `/${account.id}/meta/movie/${film.id}.json`,
    );
    expect(await detail.json()).toMatchObject({ meta: { id: film.id } });
    expect(cache.get(listId)).toBeNull();
    const status = getListSyncStatuses(lists).then((r) => {
      ready = true;
      return r;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    release();
    expect((await status).syncStatus[listId]).toMatchObject([
      { titleCount: 2 },
    ]);
  } finally {
    release();
  }
  await background.settle();
  expect(rpcCallsOf("record_catalog_refresh")).toHaveLength(1);
  expect(r2Objects.has(historyKey(account.id, source))).toBe(true);
  forgetMemoryCache();
  expect(
    (await getCachedList(listId, source))?.data.metas.map((m) => m.id),
  ).toEqual([film.id, show.id]);
});

it("does not revive a deleted List if an initial upload finishes late", async () => {
  const { account, open, release, started } = fixture();
  try {
    await open();
    await started;
    await deleteCachedList(listId);
  } finally {
    release();
  }
  await background.settle();
  forgetMemoryCache();
  expect(await getCachedList(listId, source)).toBeNull();
  expect([...r2Objects.keys()].some((k) => k.includes("/generations/"))).toBe(
    false,
  );
  expect(db.getTable("list_sync_status")).toHaveLength(0);
  expect(r2Objects.has(historyKey(account.id, source))).toBe(false);
});

it("cannot delete another instance's publication when an initial recovery is empty", async () => {
  cache.seed(listId, [film], new Date(), source);
  const result = await writeCachedList(
    listId,
    { metas: [] },
    new Date(),
    source,
    undefined,
    new Date(),
    { createOnly: true },
  );
  expect(result).toBeNull();
  forgetMemoryCache();
  expect((await getCachedList(listId, source))?.data.metas[0].id).toBe(film.id);
});

it("keeps the generation published by another instance during an initial upload", async () => {
  const { open, release, started } = fixture();
  const newer = movie("tt1375666");
  try {
    await open();
    await started;
    cache.seed(listId, [newer], new Date(), source);
  } finally {
    release();
  }
  await background.settle();
  expect(
    (await getCachedList(listId, source))?.data.metas.map((m) => m.id),
  ).toEqual([newer.id]);
  expect(
    [...r2Objects.keys()].filter((k) => k.includes("/generations/")),
  ).toHaveLength(1);
});

it("personalizes in parallel but waits for durable state with New titles enabled", async () => {
  vi.stubEnv("TMDB_API_KEY", "test");
  const { open, release, started } = fixture(true, true);
  const tmdb = Promise.withResolvers<void>();
  server.use(
    http.get("https://api.themoviedb.org/3/find/:id", () => {
      tmdb.resolve();
      return HttpResponse.json({ movie_results: [{ title: "Le film" }] });
    }),
  );
  let returned = false;
  const response = Promise.resolve(open()).then((value) => {
    returned = true;
    return value;
  });
  try {
    await Promise.all([tmdb.promise, started]);
    expect(returned).toBe(false);
  } finally {
    release();
  }
  expect(await (await response).json()).toMatchObject({
    metas: [{ name: "Le film" }],
  });
  expect(db.getTable("list_sync_status")[0]?.title_count).toBe(2);
});
