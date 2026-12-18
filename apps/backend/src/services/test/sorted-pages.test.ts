import { SORT_OPTIONS, parseSortOption } from "@stremlist/shared/constants";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { http, HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";
import app from "../../index";
import { TRAKT_AUTH } from "../../providers/trakt/api";
import {
  seedAccount,
  seedConnection,
  seedList,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { FakeImdb, IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import { metasBody, readJson } from "../../test/helpers/json";
import {
  FakeLetterboxd,
  LETTERBOXD,
} from "../../test/helpers/letterboxd.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  putR2Bytes,
  r2Deletes,
  r2Objects,
  r2Puts,
  r2Unreadable,
  r2Unwritable,
  resetR2,
} from "../../test/helpers/r2.test-utils";
import { FakeTrakt, useTraktApp } from "../../test/helpers/trakt.test-utils";
import { forgetAccountContextCache } from "../account-context";
import { CATALOG_PAGE_SIZE, LARGE_CATALOG_SIZE } from "../catalog-pages";
import type { CatalogSort } from "../catalog-sort";
import { sortCatalog } from "../catalog-sort";
import { getConnectionAccess, saveConnection } from "../connections";
import {
  deleteCachedList,
  forgetMemoryCache,
  GENERATION_MAX_REUSE_AGE_MS,
  getCachedList,
  getCachedSortedPage,
  markCachedListStale,
  SORTED_PAGES_MAX_PENDING_WRITES,
  SORTED_PAGES_WRITE_CONCURRENCY,
  writeCachedList,
} from "../list-cache";
import type { SourceMeta } from "../list-cache";
import { disconnectProvider, getListCatalog } from "../lists";
import { toFilterableMeta } from "../merged-lists";
import {
  buildSortedPages,
  extractSortedPage,
  PREPARED_SORT_KEYS,
  preparedSortKey,
  parseSortedPagesEnvelope,
} from "../sorted-pages";

const BUCKET = "http://r2.test/test-bucket";
const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();
const letterboxd = new FakeLetterboxd();

interface SentRequest {
  method: string;
  key: string;
}

const sent: SentRequest[] = [];

server.events.on("request:start", ({ request }) => {
  if (!request.url.startsWith(`${BUCKET}/`)) return;
  sent.push({
    method: request.method,
    key: decodeURIComponent(new URL(request.url).pathname).slice(
      "/test-bucket/".length,
    ),
  });
});

const sourceMetaSchema = z.object({
  id: z.string(),
  name: z.string(),
  poster: z.string().nullable(),
  posterShape: z.enum(["poster", "square", "landscape"]),
  type: z.enum(["movie", "series"]),
  genres: z.array(z.string()),
  description: z.string(),
  imdbRating: z.string().optional(),
  releaseInfo: z.string().optional(),
  director: z.array(z.string()).optional(),
  cast: z.array(z.string()).optional(),
  runtime: z.string().optional(),
  released: z.iso.datetime().optional(),
  addedAt: z.iso.datetime().optional(),
  latestEpisodeAt: z.iso.datetime().optional(),
  nextEpisodeRuntimeMinutes: z.number().int().positive().optional(),
  enrichedAt: z.iso.datetime().optional(),
  digitalReleased: z.iso.datetime().optional(),
  digitalCheckedAt: z.iso.datetime().optional(),
});

function parseTestMeta(raw: unknown) {
  const parsed = sourceMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function keysContaining(fragment: string) {
  return [...r2Objects.keys()].filter((key) => key.includes(fragment));
}

function makeRichCatalog(count = LARGE_CATALOG_SIZE + 120) {
  const genres = ["Drama", "Action", "Comedy", "Thriller", "Sci-Fi"];
  const metas: SourceMeta[] = [];
  for (let i = 0; i < count; i += 1) {
    const isSeries = i % 5 === 0;
    const year = i % 17 === 0 ? undefined : String(1960 + (i % 65));
    const rating = i % 13 === 0 ? undefined : (5 + (i % 45) / 10).toFixed(1);
    const runtime = i % 11 === 0 ? undefined : `${80 + (i % 40)}m`;
    const month = String(1 + (i % 12)).padStart(2, "0");
    const day = String(1 + (i % 28)).padStart(2, "0");
    const released =
      i % 19 === 0
        ? undefined
        : `${1970 + (i % 55)}-${month}-${day}T00:00:00.000Z`;
    const latestEpisodeAt =
      isSeries && i % 10 === 0
        ? `2026-${month}-${day}T18:00:00.000Z`
        : undefined;
    const nextEpisodeRuntimeMinutes =
      isSeries && i % 15 === 0 ? 42 + (i % 20) : undefined;
    const sameNameBucket =
      i % 25 === 0
        ? "Shared Title"
        : `Title ${String((i * 97) % count).padStart(4, "0")}`;
    const id = i === 1 ? "tt1000000" : `tt${String(1000000 + i)}`;
    metas.push({
      id,
      type: isSeries ? "series" : "movie",
      name: sameNameBucket,
      poster: `https://m.media-amazon.com/images/M/MV5B${String(i).padStart(8, "0")}._V1_.jpg`,
      posterShape: "poster",
      genres: [genres[i % genres.length]],
      description: `Plot ${i}`,
      ...(rating ? { imdbRating: rating } : {}),
      ...(year ? { releaseInfo: year } : {}),
      ...(runtime ? { runtime } : {}),
      ...(released ? { released } : {}),
      addedAt: `2026-01-${day}T00:00:00.000Z`,
      enrichedAt: "2026-12-01T00:00:00.000Z",
      ...(latestEpisodeAt ? { latestEpisodeAt } : {}),
      ...(nextEpisodeRuntimeMinutes ? { nextEpisodeRuntimeMinutes } : {}),
    });
  }
  return metas;
}

beforeEach(() => {
  useTraktApp();
  useTestEncryptionKey();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  forgetAccountContextCache();
  imdb.reset();
  trakt.reset();
  letterboxd.reset();
  sent.length = 0;
  server.use(imdb.handler, trakt.handler, ...letterboxd.handlers);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sorted-pages builder and exact sort parity", () => {
  it("matches sortCatalog + toFilterableMeta bit-for-bit across every prepared sort, tie-break and type", async () => {
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 200);
    const generation = randomUUID();
    const payload = await buildSortedPages(metas, generation);
    expect(payload).not.toBeNull();
    if (!payload) return;
    const envelope = parseSortedPagesEnvelope(
      JSON.parse(JSON.stringify(payload)),
      generation,
    );
    expect(envelope).not.toBeNull();
    if (!envelope) return;

    const cases: { sort: CatalogSort; expectedKey: string }[] = [
      { sort: { by: "title", order: "asc" }, expectedKey: "title-asc" },
      { sort: { by: "title", order: "desc" }, expectedKey: "title-desc" },
      { sort: { by: "year", order: "asc" }, expectedKey: "year-asc" },
      { sort: { by: "year", order: "desc" }, expectedKey: "year-desc" },
      { sort: { by: "rating", order: "asc" }, expectedKey: "rating-asc" },
      { sort: { by: "rating", order: "desc" }, expectedKey: "rating-desc" },
      { sort: { by: "released", order: "asc" }, expectedKey: "released-asc" },
      {
        sort: {
          by: "released",
          order: "asc",
          tieBreak: { by: "released", order: "asc" },
        },
        expectedKey: "released-asc",
      },
      {
        sort: {
          by: "released",
          order: "desc",
          tieBreak: { by: "added_at", order: "asc" },
        },
        expectedKey: "released-desc",
      },
      {
        sort: {
          by: "released",
          order: "asc",
          tieBreak: { by: "added_at", order: "desc" },
        },
        expectedKey: "released-asc:added_at-desc",
      },
      {
        sort: {
          by: "released",
          order: "desc",
          tieBreak: { by: "added_at", order: "desc" },
        },
        expectedKey: "released-desc:added_at-desc",
      },
      {
        sort: {
          by: "runtime",
          order: "asc",
          tieBreak: { by: "runtime", order: "asc" },
        },
        expectedKey: "runtime-asc",
      },
      {
        sort: {
          by: "runtime",
          order: "desc",
          tieBreak: { by: "added_at", order: "asc" },
        },
        expectedKey: "runtime-desc",
      },
      {
        sort: {
          by: "runtime",
          order: "asc",
          tieBreak: { by: "added_at", order: "desc" },
        },
        expectedKey: "runtime-asc:added_at-desc",
      },
      {
        sort: {
          by: "runtime",
          order: "desc",
          tieBreak: { by: "added_at", order: "desc" },
        },
        expectedKey: "runtime-desc:added_at-desc",
      },
      { sort: { by: "random", order: "asc" }, expectedKey: "random" },
      { sort: { by: "random", order: "desc" }, expectedKey: "random" },
      { sort: { by: "added_at", order: "asc" }, expectedKey: "added_at-asc" },
      { sort: { by: "added_at", order: "desc" }, expectedKey: "added_at-desc" },
    ];

    for (const { sort, expectedKey } of cases) {
      const key = preparedSortKey(sort);
      expect(key).toBe(expectedKey);
      if (!key) continue;

      const fullSorted = sortCatalog(metas, sort, generation);
      for (const type of ["movie", "series"] as const) {
        const expected = fullSorted
          .filter((meta) => meta.type === type)
          .slice(0, CATALOG_PAGE_SIZE)
          .map(toFilterableMeta);
        const actual = extractSortedPage(envelope, type, key, parseTestMeta);
        expect(actual).toEqual(expected);
      }
    }

    expect(
      preparedSortKey({
        by: "runtime",
        order: "asc",
        tieBreak: { by: "rating", order: "desc" },
      }),
    ).toBeNull();
    expect(
      preparedSortKey({
        by: "released",
        order: "desc",
        tieBreak: { by: "title", order: "asc" },
      }),
    ).toBeNull();
    expect(
      preparedSortKey({
        by: "released",
        order: "desc",
        tieBreak: { by: "random", order: "asc" },
      }),
    ).toBeNull();
  });

  it("supports lists where one type is empty without losing the empty page", async () => {
    const moviesOnly = makeRichCatalog(LARGE_CATALOG_SIZE).map((meta) => ({
      ...meta,
      type: "movie" as const,
    }));
    const generation = randomUUID();
    const payload = await buildSortedPages(moviesOnly, generation);
    expect(payload).not.toBeNull();
    if (!payload) return;
    const envelope = parseSortedPagesEnvelope(payload, generation);
    expect(envelope).not.toBeNull();
    if (!envelope) return;

    for (const key of PREPARED_SORT_KEYS) {
      expect(extractSortedPage(envelope, "series", key, parseTestMeta)).toEqual(
        [],
      );
      expect(
        extractSortedPage(envelope, "movie", key, parseTestMeta),
      ).toHaveLength(CATALOG_PAGE_SIZE);
    }
  });

  it("yields to the event loop between sort blocks and stops early when aborted", async () => {
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 100);
    const generation = randomUUID();

    let ticks = 0;
    let done = false;
    const countTicks = () => {
      if (done) return;
      ticks += 1;
      setTimeout(countTicks, 0);
    };
    setTimeout(countTicks, 0);
    const full = await buildSortedPages(metas, generation);
    done = true;
    expect(full).not.toBeNull();
    expect(ticks).toBeGreaterThanOrEqual(2);

    const controller = new AbortController();
    let abortedOnYield = false;
    const abortedPromise = buildSortedPages(metas, generation, {
      signal: controller.signal,
    });
    setTimeout(() => {
      abortedOnYield = true;
      controller.abort();
    }, 0);
    const aborted = await abortedPromise;
    expect(abortedOnYield).toBe(true);
    expect(aborted).toBeNull();
  });
});

describe("R2 sorted-pages storage, cold reads, cost control, cleanup and security", () => {
  it("only stores the full catalog for a component of a merged list", async () => {
    const id = `${randomUUID()}/sources/0123456789abcdef`;
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    await writeCachedList(id, { metas });
    await background.settle();
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(1);
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(0);
  });

  it("stores one compact background object without delaying writeCachedList and serves cold reads without touching /generations/", async () => {
    const id = randomUUID();
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 100);
    const source = { provider: "imdb", sourceRef: "ls9000001" };

    const putStarted = Promise.withResolvers<void>();
    const releasePut = Promise.withResolvers<void>();
    r2Puts.before = async (key) => {
      if (!key.includes("/sorted-pages/")) return;
      putStarted.resolve();
      await releasePut.promise;
    };

    const generation = await writeCachedList(id, { metas }, new Date(), source);
    await putStarted.promise;
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(0);

    forgetMemoryCache();
    expect(
      await getCachedSortedPage(id, "movie", "title-asc", { source }),
    ).toBeNull();
    expect((await getCachedList(id, source))?.data.metas).toHaveLength(
      metas.length,
    );

    releasePut.resolve();
    await background.settle();

    const sortedKeys = keysContaining(`watchlists/${id}/sorted-pages/`);
    expect(sortedKeys).toHaveLength(1);
    expect(sortedKeys[0]).toBe(
      `watchlists/${id}/sorted-pages/${generation}.json.gz`,
    );

    forgetMemoryCache();
    sent.length = 0;
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    const expectedTitleAsc = sortCatalog(
      metas,
      { by: "title", order: "asc" },
      generation,
    )
      .filter((m) => m.type === "movie")
      .slice(0, CATALOG_PAGE_SIZE)
      .map(toFilterableMeta);
    const expectedRandomSeries = sortCatalog(
      metas,
      { by: "random", order: "asc" },
      generation,
    )
      .filter((m) => m.type === "series")
      .slice(0, CATALOG_PAGE_SIZE)
      .map(toFilterableMeta);

    const [first, second] = await Promise.all([
      getCachedSortedPage(id, "movie", "title-asc", { source }),
      getCachedSortedPage(id, "series", "random", { source }),
    ]);

    expect(first?.metas).toEqual(expectedTitleAsc);
    expect(first?.generation).toBe(generation);
    expect(second?.metas).toEqual(expectedRandomSeries);
    expect(sent.filter((r) => r.key.includes("/generations/"))).toEqual([]);
    expect(sent.filter((r) => r.key.includes("/sorted-pages/"))).toHaveLength(
      1,
    );

    sent.length = 0;
    const third = await getCachedSortedPage(id, "movie", "rating-desc", {
      source,
    });
    expect(third?.metas).toEqual(
      sortCatalog(metas, { by: "rating", order: "desc" }, generation)
        .filter((m) => m.type === "movie")
        .slice(0, CATALOG_PAGE_SIZE)
        .map(toFilterableMeta),
    );
    expect(sent).toEqual([]);
  });

  it("reuses sorted-pages on unchanged generations, bounds retention to <= 2 objects, and cleans up on shrink or delete", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    vi.setSystemTime(start);
    const id = randomUUID();
    const base = makeRichCatalog(LARGE_CATALOG_SIZE);

    r2Puts.count = 0;
    const gen1 = await writeCachedList(id, { metas: base }, new Date(start));
    await background.settle();
    expect(r2Puts.count).toBe(3);
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(1);

    vi.setSystemTime(start + 15 * 60_000);
    r2Puts.count = 0;
    const gen1Reused = await writeCachedList(
      id,
      { metas: base },
      new Date(start + 15 * 60_000),
    );
    await background.settle();
    expect(gen1Reused).toBe(gen1);
    expect(r2Puts.count).toBe(1);

    vi.setSystemTime(start + 30 * 60_000);
    const v2 = [...base, { ...base[0], id: "tt9999901", name: "Added 1" }];
    const gen2 = await writeCachedList(
      id,
      { metas: v2 },
      new Date(start + 30 * 60_000),
    );
    await background.settle();
    expect(gen2).not.toBe(gen1);
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(2);

    vi.setSystemTime(start + 45 * 60_000);
    const v3 = [...v2, { ...base[0], id: "tt9999902", name: "Added 2" }];
    r2Deletes.count = 0;
    await writeCachedList(id, { metas: v3 }, new Date(start + 45 * 60_000));
    await background.settle();
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(2);
    expect(r2Deletes.count).toBe(2);

    vi.setSystemTime(start + GENERATION_MAX_REUSE_AGE_MS + 60 * 60_000);
    await writeCachedList(
      id,
      { metas: v3 },
      new Date(start + GENERATION_MAX_REUSE_AGE_MS + 60 * 60_000),
    );
    await background.settle();
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(2);

    await writeCachedList(id, { metas: base.slice(0, 5) });
    await background.settle();
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(1);
    await writeCachedList(id, { metas: base.slice(0, 6) });
    await background.settle();
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(0);

    await writeCachedList(id, { metas: base });
    await background.settle();
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(1);
    await deleteCachedList(id);
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(0);
  });

  it("enforces private connection revocation, authorization rotation, Plex access denial, and deletes private sorted-pages on disconnect", async () => {
    const account = seedAccount();
    seedConnection(account.id, "trakt");
    const listId = randomUUID();
    seedList(account.id, {
      id: listId,
      provider: "trakt",
      source_ref: "me/watchlist",
    });
    const source = { provider: "trakt", sourceRef: "me/watchlist" };
    const conn = await getConnectionAccess(account.id, "trakt");
    if (!conn) throw new Error("Expected Trakt connection");

    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    await writeCachedList(listId, { metas }, new Date(), source, conn.identity);
    await background.settle();

    forgetMemoryCache();
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    const validAuth = {
      accountId: account.id,
      byProvider: new Map([
        ["trakt" as const, { authorization: conn.identity.authorization }],
      ]),
    };
    const revokedAuth = {
      accountId: account.id,
      byProvider: new Map(),
    };

    const [allowed, denied] = await Promise.all([
      getCachedSortedPage(listId, "movie", "rating-desc", {
        source,
        authorizations: validAuth,
      }),
      getCachedSortedPage(listId, "movie", "rating-desc", {
        source,
        authorizations: revokedAuth,
      }),
    ]);
    expect(allowed?.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(denied).toBeNull();

    await saveConnection(
      account.id,
      "trakt",
      {
        accessToken: "new-token",
        refreshToken: null,
        expiresAt: null,
        scope: null,
      },
      "other-user",
      "https://example.test/callback",
    );
    expect(
      await getCachedSortedPage(listId, "movie", "rating-desc", { source }),
    ).toBeNull();

    server.use(
      http.post(
        `${TRAKT_AUTH}/oauth/revoke`,
        () => new HttpResponse(null, { status: 200 }),
      ),
    );
    await disconnectProvider(account.id, "trakt");
    expect(keysContaining(`watchlists/${listId}/sorted-pages/`)).toHaveLength(
      0,
    );

    seedConnection(account.id, "plex");
    const plexConn = await getConnectionAccess(account.id, "plex");
    if (!plexConn) throw new Error("Expected Plex connection");
    const plexListId = randomUUID();
    const plexSource = { provider: "plex", sourceRef: "users/me/watchlist" };
    const started = new Date("2026-10-01T10:00:00.000Z");
    await writeCachedList(
      plexListId,
      { metas },
      started,
      plexSource,
      plexConn.identity,
      started,
    );
    await background.settle();
    forgetMemoryCache();
    expect(
      await getCachedSortedPage(plexListId, "movie", "title-asc", {
        source: plexSource,
      }),
    ).not.toBeNull();

    db.getTable("list_sync_status").push({
      list_id: plexListId,
      provider: "plex",
      source_ref: "users/me/watchlist",
      access_denied_at: "2026-10-01T11:00:00.000Z",
    });
    expect(
      await getCachedSortedPage(plexListId, "movie", "title-asc", {
        source: plexSource,
      }),
    ).toBeNull();
  });

  it("falls back safely when the sorted-pages object is corrupted or unreadable", async () => {
    const id = randomUUID();
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    const source = { provider: "imdb", sourceRef: "ls9000002" };
    await writeCachedList(id, { metas }, new Date(), source);
    await background.settle();

    const spKey = keysContaining(`watchlists/${id}/sorted-pages/`)[0];
    expect(spKey).toBeDefined();
    putR2Bytes(spKey, gzipSync(Buffer.from('{"version":1,"broken":true}')));
    forgetMemoryCache();

    const res = await getListCatalog(
      { id, provider: "imdb", sourceRef: "ls9000002" },
      {
        accountId: "sl_0000000000000000000000",
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(res.metas.filter((m) => m.type === "movie").slice(0, 5)).toEqual(
      sortCatalog(metas, { by: "title", order: "asc" }, "")
        .filter((m) => m.type === "movie")
        .slice(0, 5)
        .map(toFilterableMeta),
    );
  });

  it("does not fail writeCachedList when the background sorted-pages PutObject is denied", async () => {
    const id = randomUUID();
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    r2Unwritable.add(`watchlists/${id}/sorted-pages/`);
    const warnSpy = vi.spyOn(console, "warn");

    await expect(
      writeCachedList(id, { metas }, new Date()),
    ).resolves.toBeDefined();
    await background.settle();

    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    forgetMemoryCache();
    expect((await getCachedList(id))?.data.metas).toHaveLength(metas.length);
  });

  it("yields to the event loop before starting sorted-pages work after writeCachedList", async () => {
    const id = randomUUID();
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    const events: string[] = [];

    r2Puts.before = async (key) => {
      if (key.includes("/sorted-pages/")) events.push("sorted-pages-put");
    };

    await writeCachedList(id, { metas }, new Date());
    events.push("after-write");
    await Promise.resolve();
    events.push("after-microtask");
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        events.push("timer-turn");
        resolve();
      }, 0),
    );
    await background.settle();

    expect(events.indexOf("after-write")).toBeLessThan(
      events.indexOf("sorted-pages-put"),
    );
    expect(events.indexOf("after-microtask")).toBeLessThan(
      events.indexOf("sorted-pages-put"),
    );
    expect(events.indexOf("timer-turn")).toBeLessThan(
      events.indexOf("sorted-pages-put"),
    );
  });

  it("prepares all 10 simultaneous large list syncs with bounded concurrency and cold page-1 reads", async () => {
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    const ids = Array.from({ length: 10 }, () => randomUUID());
    let inFlightPuts = 0;
    let maxConcurrentPuts = 0;

    r2Puts.before = async (key) => {
      if (!key.includes("/sorted-pages/")) return;
      inFlightPuts += 1;
      maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlightPuts -= 1;
    };

    r2Puts.count = 0;
    const generations = await Promise.all(
      ids.map((id) => writeCachedList(id, { metas }, new Date())),
    );
    await background.settle();

    expect(maxConcurrentPuts).toBeGreaterThanOrEqual(1);
    expect(maxConcurrentPuts).toBeLessThanOrEqual(
      SORTED_PAGES_WRITE_CONCURRENCY,
    );
    expect(r2Puts.count).toBe(30);
    for (let i = 0; i < ids.length; i += 1) {
      expect(keysContaining(`watchlists/${ids[i]}/sorted-pages/`)).toEqual([
        `watchlists/${ids[i]}/sorted-pages/${generations[i]}.json.gz`,
      ]);
    }

    forgetMemoryCache();
    sent.length = 0;
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    const coldPages = await Promise.all(
      ids.map((id) => getCachedSortedPage(id, "movie", "rating-desc")),
    );
    for (const page of coldPages) {
      expect(page?.metas).toHaveLength(CATALOG_PAGE_SIZE);
    }
    expect(sent.filter((r) => r.key.includes("/generations/"))).toEqual([]);
  });

  it("cancels pending sorted-pages writes on overwrite or delete and bounds burst backlog", async () => {
    const base = makeRichCatalog(LARGE_CATALOG_SIZE);
    const id = randomUUID();
    const v2 = [...base, { ...base[0], id: "tt9999991", name: "ZZZ Added" }];

    await writeCachedList(id, { metas: base }, new Date());
    const gen2 = await writeCachedList(id, { metas: v2 }, new Date());
    await background.settle();
    expect(keysContaining(`watchlists/${id}/sorted-pages/`)).toEqual([
      `watchlists/${id}/sorted-pages/${gen2}.json.gz`,
    ]);

    const deleteId = randomUUID();
    await writeCachedList(deleteId, { metas: base }, new Date());
    await deleteCachedList(deleteId);
    await background.settle();
    expect(keysContaining(`watchlists/${deleteId}/sorted-pages/`)).toEqual([]);

    const releasePuts = Promise.withResolvers<void>();
    r2Puts.before = async (key) => {
      if (!key.includes("/sorted-pages/")) return;
      await releasePuts.promise;
    };

    const burstCount = SORTED_PAGES_MAX_PENDING_WRITES + 6;
    const burstIds = Array.from({ length: burstCount }, () => randomUUID());
    await Promise.all(
      burstIds.map((burstId) =>
        writeCachedList(burstId, { metas: base }, new Date()),
      ),
    );
    releasePuts.resolve();
    await background.settle();

    const storedBurstKeys = burstIds.flatMap((burstId) =>
      keysContaining(`watchlists/${burstId}/sorted-pages/`),
    );
    expect(storedBurstKeys.length).toBeGreaterThanOrEqual(
      SORTED_PAGES_MAX_PENDING_WRITES,
    );
    expect(storedBurstKeys.length).toBeLessThanOrEqual(
      SORTED_PAGES_WRITE_CONCURRENCY + SORTED_PAGES_MAX_PENDING_WRITES,
    );

    const evictedId = burstIds.find(
      (burstId) =>
        keysContaining(`watchlists/${burstId}/sorted-pages/`).length === 0,
    );
    expect(evictedId).toBeDefined();
    if (evictedId) {
      forgetMemoryCache();
      sent.length = 0;
      const repairedRead = await getListCatalog(
        { id: evictedId, provider: "imdb", sourceRef: "ls9000099" },
        {
          accountId: "sl_0000000000000000000000",
          sort: { by: "title", order: "asc" },
          prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
          allowConnection: false,
          policy: "catalog",
        },
      );
      await background.settle();
      expect(repairedRead.metas.length).toBeGreaterThan(0);
      expect(
        keysContaining(`watchlists/${evictedId}/sorted-pages/`),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/sorted-pages/"),
        ),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/generations/"),
        ),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "PUT" && r.key.includes("/sorted-pages/"),
        ),
      ).toHaveLength(1);
    }
  });

  it("coalesces cold manifest and sorted-pages GETs across 2 and 13 simultaneous readers", async () => {
    const id = randomUUID();
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 50);
    const source = { provider: "imdb", sourceRef: "ls9000123" } as const;
    await writeCachedList(id, { metas }, new Date(), source);
    await background.settle();

    for (const readers of [2, 13]) {
      forgetMemoryCache();
      sent.length = 0;
      const responses = await Promise.all(
        SORT_OPTIONS.slice(0, readers).map((option, index) =>
          getListCatalog(
            { id, ...source },
            {
              accountId: "sl_0000000000000000000000",
              allowConnection: false,
              policy: "catalog",
              sort: parseSortOption(option.value),
              prefix: {
                limit: CATALOG_PAGE_SIZE,
                type: index % 2 ? "movie" : "series",
              },
            },
          ),
        ),
      );
      expect(responses.every((res) => res.metas.length > 0)).toBe(true);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.endsWith("/manifest.json"),
        ),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/sorted-pages/"),
        ),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/generations/"),
        ),
      ).toHaveLength(0);
    }
  });

  it("does not cancel a newer preparation when a fallback reader finishes late", async () => {
    const id = randomUUID();
    const source = { provider: "imdb", sourceRef: "ls9000135" } as const;
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 50);
    const old = await writeCachedList(id, { metas }, new Date(), source);
    await background.settle();
    const prefix = "watchlists/" + id + "/sorted-pages/";
    r2Objects.delete(prefix + old + ".json.gz");
    forgetMemoryCache();
    expect(
      await getCachedSortedPage(id, "movie", "title-asc", { source }),
    ).toBeNull();

    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    server.use(
      http.get(
        BUCKET + "/watchlists/" + id + "/generations/" + old + ".json.gz",
        async () => {
          reading.resolve();
          await resume.promise;
          return undefined;
        },
      ),
    );
    const fallback = getCachedList(id, source);
    await reading.promise;
    const next = await writeCachedList(
      id,
      { metas: metas.slice(1) },
      new Date(),
      source,
    );
    resume.resolve();
    expect((await fallback)?.generation).toBe(old);
    await background.settle();
    expect(keysContaining(prefix)).toEqual([prefix + next + ".json.gz"]);
  });

  it("self-repairs a missing sorted-pages object once in the background after a failed PUT and unchanged republish, without looping", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    try {
      const start = Date.parse("2026-10-01T00:00:00.000Z");
      vi.setSystemTime(start);

      const id = randomUUID();
      const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 50);
      const source = { provider: "imdb", sourceRef: "ls9000124" } as const;
      const prefix = `watchlists/${id}/sorted-pages/`;

      r2Unwritable.add(prefix);
      const warnSpy = vi.spyOn(console, "warn");
      const g1 = await writeCachedList(id, { metas }, new Date(start), source);
      await background.settle();
      expect(keysContaining(prefix)).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalled();

      r2Unwritable.delete(prefix);
      forgetMemoryCache();
      const g2 = await writeCachedList(id, { metas }, new Date(start), source);
      await background.settle();
      expect(g2).toBe(g1);
      expect(keysContaining(prefix)).toHaveLength(0);

      forgetMemoryCache();
      sent.length = 0;
      const [resA, resB] = await Promise.all([
        getListCatalog(
          { id, ...source },
          {
            accountId: "sl_0000000000000000000000",
            allowConnection: false,
            policy: "catalog",
            sort: { by: "random", order: "asc" },
            prefix: { limit: CATALOG_PAGE_SIZE, type: "movie" },
          },
        ),
        getListCatalog(
          { id, ...source },
          {
            accountId: "sl_0000000000000000000000",
            allowConnection: false,
            policy: "catalog",
            sort: { by: "rating", order: "desc" },
            prefix: { limit: CATALOG_PAGE_SIZE, type: "movie" },
          },
        ),
      ]);
      await background.settle();

      expect(resA.metas).toHaveLength(metas.length);
      expect(resB.metas).toHaveLength(metas.length);
      expect(keysContaining(prefix)).toEqual([`${prefix}${g1}.json.gz`]);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.endsWith("/manifest.json"),
        ),
      ).toHaveLength(2);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/sorted-pages/"),
        ),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/generations/"),
        ),
      ).toHaveLength(1);
      expect(
        sent.filter(
          (r) => r.method === "PUT" && r.key.includes("/sorted-pages/"),
        ),
      ).toHaveLength(1);

      forgetMemoryCache();
      sent.length = 0;
      for (const key of keysContaining("/generations/")) r2Unreadable.add(key);
      const coldAfterRepair = await getListCatalog(
        { id, ...source },
        {
          accountId: "sl_0000000000000000000000",
          allowConnection: false,
          policy: "catalog",
          sort: { by: "random", order: "asc" },
          prefix: { limit: CATALOG_PAGE_SIZE, type: "movie" },
        },
      );
      expect(coldAfterRepair.metas).toHaveLength(CATALOG_PAGE_SIZE);
      expect(
        sent.filter(
          (r) => r.method === "GET" && r.key.includes("/generations/"),
        ),
      ).toHaveLength(0);
      r2Unreadable.clear();

      const stuckId = randomUUID();
      const stuckPrefix = `watchlists/${stuckId}/sorted-pages/`;
      r2Unwritable.add(stuckPrefix);
      await writeCachedList(stuckId, { metas }, new Date(start), source);
      await background.settle();
      forgetMemoryCache();
      sent.length = 0;

      await getListCatalog(
        { id: stuckId, ...source },
        {
          accountId: "sl_0000000000000000000000",
          allowConnection: false,
          policy: "catalog",
          sort: { by: "title", order: "asc" },
          prefix: { limit: CATALOG_PAGE_SIZE, type: "movie" },
        },
      );
      await background.settle();
      expect(
        sent.filter((r) => r.method === "PUT" && r.key.startsWith(stuckPrefix)),
      ).toHaveLength(1);

      vi.setSystemTime(start + 61_000);
      sent.length = 0;
      await getListCatalog(
        { id: stuckId, ...source },
        {
          accountId: "sl_0000000000000000000000",
          allowConnection: false,
          policy: "catalog",
          sort: { by: "title", order: "asc" },
          prefix: { limit: CATALOG_PAGE_SIZE, type: "movie" },
        },
      );
      await background.settle();
      expect(
        sent.filter((r) => r.method === "PUT" && r.key.startsWith(stuckPrefix)),
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("end-to-end catalog flows: first import, fallbacks, freshness, per-account posters and metadata", () => {
  it("handles a first import without sync on a large list with global sort accurately, then serves cold reads via sorted-pages", async () => {
    const listId = randomUUID();
    const sourceRef = "ls9100001";
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 50);
    imdb.lists.set(sourceRef, metas);

    const first = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: "sl_0000000000000000000000",
        sort: { by: "year", order: "desc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    await background.settle();

    const expectedMovieIds = sortCatalog(
      metas,
      { by: "year", order: "desc" },
      "unused",
    )
      .filter((m) => m.type === "movie")
      .slice(0, CATALOG_PAGE_SIZE)
      .map((m) => m.id);
    const firstPageMovies = first.metas
      .filter((m) => m.type === "movie")
      .slice(0, CATALOG_PAGE_SIZE);
    expect(firstPageMovies.map((m) => m.id)).toEqual(expectedMovieIds);
    expect(keysContaining(`watchlists/${listId}/sorted-pages/`)).toHaveLength(
      1,
    );

    forgetMemoryCache();
    imdb.reset();
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    const cold = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: "sl_0000000000000000000000",
        sort: { by: "year", order: "desc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(cold.metas).toEqual(firstPageMovies);
    expect(imdb.requests).toEqual([]);
  });

  it("preserves per-account posters and metadata, and falls back to full catalog for filters, search, skip and non-canonical tie-breaks", async () => {
    const account = seedAccount({
      poster_source: "rpdb",
      rpdb_api_key: "t0-free-rpdb",
      metadata_language: "stremio",
    });
    const listId = randomUUID();
    const sourceRef = "ls9100002";
    seedList(account.id, {
      id: listId,
      provider: "imdb",
      source_ref: sourceRef,
      sort_option: "rating-desc",
    });

    const metas = makeRichCatalog(LARGE_CATALOG_SIZE + 50);
    const generation = await writeCachedList(listId, { metas }, new Date(), {
      provider: "imdb",
      sourceRef,
    });
    await background.settle();

    forgetMemoryCache();
    sent.length = 0;
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    const res = await app.request(
      `/${account.id}/catalog/movie/wl-${listId}-movie.json`,
    );
    expect(res.status).toBe(200);
    const catalogResponseSchema = z.object({
      metas: z.array(
        z.object({
          id: z.string(),
          poster: z.string().nullable(),
          description: z.string().optional(),
        }),
      ),
    });
    const body = await readJson(res, catalogResponseSchema);
    const expectedRatingMovies = sortCatalog(
      metas,
      { by: "rating", order: "desc" },
      generation,
    )
      .filter((m) => m.type === "movie")
      .slice(0, CATALOG_PAGE_SIZE);

    expect(body.metas.map((m) => m.id)).toEqual(
      expectedRatingMovies.map((m) => m.id),
    );
    expect(body.metas[0].poster).toContain(
      `https://api.ratingposterdb.com/t0-free-rpdb/imdb/poster-default/${expectedRatingMovies[0].id}.jpg`,
    );
    expect(body.metas[0]).not.toHaveProperty("description");
    expect(sent.filter((r) => r.key.includes("/generations/"))).toEqual([]);

    const storedAccount = db
      .getTable("accounts")
      .find((row) => row.id === account.id);
    if (!storedAccount) throw new Error("Expected seeded account");
    storedAccount.poster_source = "imdb";
    storedAccount.rpdb_api_key = null;
    storedAccount.metadata_language = "en-US";
    forgetAccountContextCache();
    forgetMemoryCache();

    const updatedRes = await app.request(
      `/${account.id}/catalog/movie/wl-${listId}-movie.json`,
    );
    const updatedBody = await readJson(updatedRes, metasBody);
    expect(updatedBody.metas[0].poster).toContain("m.media-amazon.com");
    expect(updatedBody.metas[0].description).toBe(
      expectedRatingMovies[0].description,
    );

    r2Unreadable.clear();
    forgetMemoryCache();

    const shortestRes = await app.request(
      `/${account.id}/catalog/movie/wl-${listId}-movie/genre=Shortest.json`,
    );
    const shortestBody = await readJson(shortestRes, metasBody);
    const expectedShortest = sortCatalog(
      metas,
      {
        by: "runtime",
        order: "asc",
        tieBreak: { by: "rating", order: "desc" },
      },
      generation,
    )
      .filter((m) => m.type === "movie")
      .slice(0, CATALOG_PAGE_SIZE);
    expect(shortestBody.metas.map((m) => m.id)).toEqual(
      expectedShortest.map((m) => m.id),
    );

    forgetMemoryCache();
    const page2Res = await app.request(
      `/${account.id}/catalog/movie/wl-${listId}-movie/skip=100.json`,
    );
    const page2Body = await readJson(page2Res, metasBody);
    const expectedPage2 = sortCatalog(
      metas,
      { by: "rating", order: "desc" },
      generation,
    )
      .filter((m) => m.type === "movie")
      .slice(100, 200);
    expect(page2Body.metas.map((m) => m.id)).toEqual(
      expectedPage2.map((m) => m.id),
    );

    forgetMemoryCache();
    const genreRes = await app.request(
      `/${account.id}/catalog/movie/wl-${listId}-movie/genre=Action.json`,
    );
    const genreBody = await readJson(genreRes, metasBody);
    expect(genreBody.metas.every((m) => m.genres.includes("Action"))).toBe(
      true,
    );
    expect(genreBody.metas).toHaveLength(CATALOG_PAGE_SIZE);

    forgetMemoryCache();
    const targetMovie = metas.find(
      (m) => m.type === "movie" && m.name !== "Shared Title",
    );
    if (!targetMovie) throw new Error("Expected a unique movie title");
    const searchRes = await app.request(
      `/${account.id}/catalog/movie/wl-${listId}-movie/search=${encodeURIComponent(targetMovie.name)}.json`,
    );
    const searchBody = await readJson(searchRes, metasBody);
    expect(searchBody.metas.map((m) => m.id)).toContain(targetMovie.id);
  });

  it("respects markCachedListStale, provider refresh on expiry, and stale sorted-pages fallback on outage", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    vi.setSystemTime(start);

    const listId = randomUUID();
    const sourceRef = "ls9100003";
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    await writeCachedList(listId, { metas }, new Date(start), {
      provider: "imdb",
      sourceRef,
    });
    await background.settle();

    await markCachedListStale(listId);
    forgetMemoryCache();
    const freshMovie: SourceMeta = {
      ...metas[0],
      id: "tt8888888",
      type: "movie",
      name: "AAA Brand New",
      imdbRating: "9.9",
    };
    imdb.lists.set(sourceRef, [freshMovie]);

    const revalidated = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: "sl_0000000000000000000000",
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(revalidated.metas.map((m) => m.id)).toEqual([freshMovie.id]);

    await writeCachedList(listId, { metas }, new Date(start), {
      provider: "imdb",
      sourceRef,
    });
    await background.settle();
    vi.setSystemTime(start + 2 * 60 * 60_000);
    forgetMemoryCache();
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);
    server.use(
      http.post(IMDB_GRAPHQL, () => new HttpResponse(null, { status: 503 })),
    );

    const fallback = await getListCatalog(
      { id: listId, provider: "imdb", sourceRef },
      {
        accountId: "sl_0000000000000000000000",
        sort: { by: "rating", order: "desc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    expect(fallback.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(fallback.metas[0].imdbRating).toBe("9.4");
  });

  it("serves expired queued (Letterboxd) large list via sorted-pages stale-while-revalidate without touching /generations/", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    vi.setSystemTime(start);

    const listId = randomUUID();
    const sourceRef = "users/leo/lists/big-list";
    const metas = makeRichCatalog(LARGE_CATALOG_SIZE);
    await writeCachedList(listId, { metas }, new Date(start), {
      provider: "letterboxd",
      sourceRef,
    });
    await background.settle();

    vi.setSystemTime(start + 7 * 60 * 60_000);
    letterboxd.fail(`${LETTERBOXD}/leo/list/big-list/`, 503);
    forgetMemoryCache();
    sent.length = 0;
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    const res = await getListCatalog(
      { id: listId, provider: "letterboxd", sourceRef },
      {
        accountId: "sl_0000000000000000000000",
        sort: { by: "title", order: "asc" },
        prefix: { type: "movie", limit: CATALOG_PAGE_SIZE },
        allowConnection: false,
        policy: "catalog",
      },
    );
    await background.settle();

    expect(res.metas).toHaveLength(CATALOG_PAGE_SIZE);
    expect(sent.filter((r) => r.key.includes("/generations/"))).toEqual([]);
    expect(letterboxd.urls).toEqual([`${LETTERBOXD}/leo/list/big-list/`]);
  });
});
