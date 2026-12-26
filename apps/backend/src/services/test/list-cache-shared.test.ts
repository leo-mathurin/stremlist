import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { movie } from "../../test/helpers/account.fixture";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  r2Objects,
  r2Puts,
  r2Unreadable,
  resetR2,
} from "../../test/helpers/r2.test-utils";
import { useRuntimeCache } from "../../test/helpers/runtime-cache.test-utils";
import {
  deleteCachedList,
  forgetMemoryCache,
  getCachedList,
  isNewCatalog,
  markCachedListStale,
  writeCachedList,
} from "../list-cache";

const server = useMswServer();
const shared = useRuntimeCache();

const LIST = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const OLD = movie("tt0111161", { name: "Old" });
const NEW = movie("tt0068646", { name: "New" });
const MANIFEST = `watchlists/${LIST}/manifest.json`;

const reads: string[] = [];
server.events.on("request:start", ({ request }) => {
  if (request.method === "GET") {
    reads.push(
      request.url.includes("/generations/")
        ? "catalog"
        : request.url.includes("manifest.json")
          ? "manifest"
          : request.url,
    );
  }
});

async function titles(listId = LIST) {
  const list = await getCachedList(listId);
  return list && list.data.metas.map(({ name }) => name);
}

async function onAnotherInstance() {
  await shared.settle();
  forgetMemoryCache();
  reads.length = 0;
}

beforeEach(() => {
  resetR2();
  cache.reset();
  reads.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the list cache that instances share", () => {
  it("opens a list that another instance opened without a storage read", async () => {
    cache.seed(LIST, [OLD]);
    expect(await titles()).toEqual(["Old"]);
    expect(reads).toEqual(["manifest", "catalog"]);

    await onAnotherInstance();
    expect(await titles()).toEqual(["Old"]);
    expect(reads).toEqual([]);
  });

  it("keeps list identifiers out of the names that Vercel shows", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    await shared.settle();
    expect(shared.entries.size).toBe(2);
    expect([...shared.state.names]).toEqual([""]);
    expect([...shared.entries.keys()].join()).not.toContain(LIST);
  });

  it("trusts a manifest for 60 s in total, across instances", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    vi.advanceTimersByTime(40_000);
    await onAnotherInstance();
    await titles();
    expect(reads).toEqual([]);

    vi.advanceTimersByTime(21_000);
    await titles();
    expect(reads).toEqual(["manifest"]);
  });

  it("reads only the manifest from storage after 60 s", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    vi.advanceTimersByTime(60 * 60_000);
    await onAnotherInstance();
    expect(await titles()).toEqual(["Old"]);
    expect(reads).toEqual(["manifest"]);
  });

  it("shows a refresh at once on an instance that shares the old copy", async () => {
    await writeCachedList(LIST, { metas: [OLD] });
    await onAnotherInstance();
    await writeCachedList(LIST, { metas: [NEW] });
    await onAnotherInstance();
    expect(await titles()).toEqual(["New"]);
    expect(reads).toEqual(["catalog"]);
  });

  it("shows a list marked stale as stale on every instance", async () => {
    await writeCachedList(LIST, { metas: [OLD] });
    await onAnotherInstance();
    await markCachedListStale(LIST);
    await onAnotherInstance();
    expect((await getCachedList(LIST))?.cachedAt.getTime()).toBe(0);
  });

  it("stops serving a deleted list on every instance, and drops its titles", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    await onAnotherInstance();
    await deleteCachedList(LIST);
    await onAnotherInstance();
    expect(await titles()).toBeNull();
    expect(isNewCatalog(LIST)).toBe(false);
    const kept = [...shared.entries.values()].map(({ value }) => value).join();
    expect(kept).not.toContain("gzip");
  });

  it("stops serving a deleted list even when its shared titles remain", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    await shared.settle();
    const before = [...shared.entries];
    await deleteCachedList(LIST);
    for (const [key, entry] of before) {
      if (entry.value.includes("gzip")) shared.entries.set(key, entry);
    }
    await onAnotherInstance();
    expect(await titles()).toBeNull();
    expect(reads).toEqual([]);
  });

  it("drops the shared titles of every earlier refresh when a list is deleted", async () => {
    for (const name of ["First", "Second", "Third"]) {
      await writeCachedList(LIST, { metas: [movie("tt0111161", { name })] });
      await onAnotherInstance();
      expect(await titles()).toEqual([name]);
      await onAnotherInstance();
    }
    await deleteCachedList(LIST);
    const kept = [...shared.entries.values()].map(({ value }) => value).join();
    expect(kept).not.toContain("gzip");
  });

  it("never shares that a list is missing, so a first opening stays new", async () => {
    expect(await titles()).toBeNull();
    await shared.settle();
    expect(isNewCatalog(LIST)).toBe(true);
    expect(shared.entries.size).toBe(0);
  });

  it("does not share a manifest that a write replaced during its read", async () => {
    await writeCachedList(LIST, { metas: [OLD] });
    await onAnotherInstance();
    shared.entries.clear();
    const opening = titles();
    await writeCachedList(LIST, { metas: [NEW] });
    await opening;
    await onAnotherInstance();
    expect(await titles()).toEqual(["New"]);
  });

  it("refuses an entry that belongs to another list", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    await shared.settle();
    const stored = [...shared.entries.values()];
    cache.seed(OTHER, [NEW]);
    await titles(OTHER);
    await shared.settle();
    for (const [index, key] of [...shared.entries.keys()].slice(2).entries()) {
      shared.entries.set(key, stored[index]);
    }
    await onAnotherInstance();
    expect(await titles(OTHER)).toEqual(["New"]);
  });

  it("goes to storage when the shared titles are damaged", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    await shared.settle();
    for (const entry of shared.entries.values()) {
      entry.value = entry.value.replace(/"gzip":"[^"]*"/, '"gzip":"AAAA"');
    }
    await onAnotherInstance();
    expect(await titles()).toEqual(["Old"]);
    expect(reads).toEqual(["catalog"]);
  });

  it("re-reads the manifest from storage when its titles are gone", async () => {
    await writeCachedList(LIST, { metas: [OLD] });
    await onAnotherInstance();
    const outdated = structuredClone([...shared.entries]);
    await writeCachedList(LIST, { metas: [NEW] });
    for (const key of r2Objects.keys()) {
      if (key.includes("/generations/")) {
        if (!r2Objects.get(MANIFEST)?.includes(`"catalogKey":"${key}"`)) {
          r2Objects.delete(key);
        }
      }
    }
    for (const [key, entry] of outdated) shared.entries.set(key, entry);
    await onAnotherInstance();
    expect(await titles()).toEqual(["New"]);
  });

  it.each(["fails", "hangs"] as const)(
    "opens and saves lists from storage when the shared cache %s",
    async (mode) => {
      cache.seed(LIST, [OLD]);
      shared.state.mode = mode;
      expect(await titles()).toEqual(["Old"]);
      await writeCachedList(LIST, { metas: [NEW] });
      forgetMemoryCache();
      expect(await titles()).toEqual(["New"]);
      expect(r2Puts.count).toBeGreaterThan(0);
    },
  );

  it("stops asking a shared cache that hangs, then tries again", async () => {
    cache.seed(LIST, [OLD]);
    shared.state.mode = "hangs";
    for (let opening = 0; opening < 5; opening++) {
      forgetMemoryCache();
      await titles();
    }
    expect(shared.state.reads).toBe(3);
    shared.state.mode = "ok";
    vi.advanceTimersByTime(30_000);
    forgetMemoryCache();
    await titles();
    expect(shared.state.reads).toBe(5);
  });

  it("keeps a list open during a storage outage while the shared copy lives", async () => {
    cache.seed(LIST, [OLD]);
    await titles();
    await onAnotherInstance();
    for (const key of r2Objects.keys()) r2Unreadable.add(key);
    expect(await titles()).toEqual(["Old"]);
  });
});
