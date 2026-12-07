import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { traktProvider } from "../../providers/trakt";
import type {
  ProviderAdapter,
  ResolverStrategy,
  SourceEntry,
} from "../../providers/types";
import {
  db,
  postgrestRequests,
  resetRpc,
} from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { forgetResolverMemory, resolveEntries } from "../resolver";

useMswServer();

const DAY = 24 * 60 * 60_000;

function tmdb(id: number) {
  return {
    externalIds: { tmdb: { id, type: "movie" } },
    type: "movie",
  } satisfies SourceEntry;
}

function makeAdapter(known: Record<number, string>) {
  const strategy: ResolverStrategy = {
    name: "test",
    resolve(entries) {
      return Promise.resolve(
        new Map(
          entries.flatMap((entry, index) => {
            const imdbId = known[entry.externalIds?.tmdb?.id ?? -1];
            return imdbId ? [[index, imdbId] as const] : [];
          }),
        ),
      );
    },
  };
  return {
    ...traktProvider,
    resolutionKey: (entry) =>
      entry.externalIds?.tmdb
        ? {
            namespace: `tmdb:${entry.externalIds.tmdb.type}`,
            externalId: String(entry.externalIds.tmdb.id),
          }
        : null,
    resolverStrategies: [strategy],
  } satisfies ProviderAdapter;
}

function titleIdMapReads() {
  return postgrestRequests.filter(
    (req) => req.method === "GET" && req.table === "title_id_map",
  );
}

beforeEach(() => {
  db.reset();
  resetRpc();
  forgetResolverMemory();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("resolver process LRU", () => {
  it("caches resolved mappings for 6 hours and skips repeat title_id_map queries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(start);

    db.insert("title_id_map", {
      namespace: "tmdb:movie",
      external_id: "550",
      imdb_id: "tt0137523",
      retry_after: null,
    });

    postgrestRequests.length = 0;
    const first = await resolveEntries(makeAdapter({}), [tmdb(550)]);
    expect(first.resolved.map((r) => r.imdbId)).toEqual(["tt0137523"]);
    expect(titleIdMapReads()).toHaveLength(1);

    vi.setSystemTime(start + 5 * 60 * 60_000);
    postgrestRequests.length = 0;
    const second = await resolveEntries(makeAdapter({}), [tmdb(550)]);
    expect(second.resolved.map((r) => r.imdbId)).toEqual(["tt0137523"]);
    expect(titleIdMapReads()).toHaveLength(0);

    vi.setSystemTime(start + 7 * 60 * 60_000);
    postgrestRequests.length = 0;
    const third = await resolveEntries(makeAdapter({}), [tmdb(550)]);
    expect(third.resolved.map((r) => r.imdbId)).toEqual(["tt0137523"]);
    expect(titleIdMapReads()).toHaveLength(1);
  });

  it("keeps unresolved rows out of memory so a mapping resolved elsewhere shows on the next read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(start);

    postgrestRequests.length = 0;
    const first = await resolveEntries(makeAdapter({}), [tmdb(7)]);
    expect(first.unresolvedEntries).toHaveLength(1);
    expect(titleIdMapReads()).toHaveLength(1);

    vi.setSystemTime(start + DAY - 60_000);
    postgrestRequests.length = 0;
    const beforeExpiry = await resolveEntries(makeAdapter({ 7: "tt0000007" }), [
      tmdb(7),
    ]);
    expect(beforeExpiry.unresolvedEntries).toHaveLength(1);
    expect(titleIdMapReads()).toHaveLength(1);

    vi.setSystemTime(start + DAY + 1_000);
    postgrestRequests.length = 0;
    const afterExpiry = await resolveEntries(makeAdapter({ 7: "tt0000007" }), [
      tmdb(7),
    ]);
    expect(afterExpiry.resolved.map((r) => r.imdbId)).toEqual(["tt0000007"]);
    expect(titleIdMapReads()).toHaveLength(1);

    postgrestRequests.length = 0;
    const warm = await resolveEntries(makeAdapter({}), [tmdb(7)]);
    expect(warm.resolved.map((r) => r.imdbId)).toEqual(["tt0000007"]);
    expect(titleIdMapReads()).toHaveLength(0);
  });
});
