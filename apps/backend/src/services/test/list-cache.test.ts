import type { StremioMeta } from "@stremlist/shared/stremio.types";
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
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  seedAccount,
  seedConnection,
} from "../../test/helpers/account.fixture";
import { db } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  putR2Bytes,
  r2Bytes,
  r2Deletes,
  r2Objects,
  r2Puts,
  r2Undeletable,
  r2Unreadable,
  r2Unwritable,
  resetR2,
} from "../../test/helpers/r2.test-utils";
import { encryptSecret } from "../../lib/crypto";
import { getConnectionAccess, saveConnection } from "../connections";
import {
  deleteCachedList,
  findCachedMeta,
  forgetMemoryCache,
  GENERATION_MAX_REUSE_AGE_MS,
  getCachedList,
  getCachedListSummary,
  markCachedListStale,
  rememberPageMetas,
  writeCachedList,
} from "../list-cache";

const BUCKET = "http://r2.test/test-bucket";
const server = useMswServer();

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

function requiredKey(key: string | undefined) {
  if (!key) throw new Error("R2 test is missing a key");
  return key;
}

function manifestKeyOf(id: string) {
  return `watchlists/${id}/manifest.json`;
}

function keysContaining(text: string) {
  return [...r2Objects.keys()].filter((key) => key.includes(text));
}

function snapshot() {
  return new Map(
    [...r2Objects.keys()].map((key) => [key, r2Bytes(key) ?? Buffer.alloc(0)]),
  );
}

function restore(objects: Map<string, Buffer>) {
  r2Objects.clear();
  for (const [key, bytes] of objects) putR2Bytes(key, bytes);
}

function etagOf(bytes: Buffer) {
  return `"${createHash("md5").update(bytes).digest("hex")}"`;
}

function afterNextManifestWrite(id: string, then: () => Promise<void>) {
  const key = manifestKeyOf(id);
  server.use(
    http.put(
      `${BUCKET}/${key}`,
      async ({ request }) => {
        const current = r2Bytes(key);
        if (
          current === undefined ||
          etagOf(current) !== request.headers.get("If-Match")
        ) {
          return new HttpResponse(null, { status: 412 });
        }
        const bytes = Buffer.from(await request.arrayBuffer());
        putR2Bytes(key, bytes);
        await then();
        return new HttpResponse(null, {
          status: 200,
          headers: { ETag: etagOf(bytes) },
        });
      },
      { once: true },
    ),
  );
}

const MOVIE: StremioMeta = {
  id: "tt0111161",
  type: "movie",
  name: "The Shawshank Redemption",
  poster: "https://example.com/poster.jpg",
  posterShape: "poster",
  genres: ["Drama"],
  description: "A film.",
};

const GODFATHER = { ...MOVIE, id: "tt0068646", name: "The Godfather" };
const DRAMA_SUMMARY = { movie: ["Drama"], series: [] };
const TRAKT_WATCHLIST = { provider: "trakt", sourceRef: "me/watchlist" };

let sequence = 0;
function watchlistId() {
  sequence += 1;
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function expectOnlyManifestRead(id: string) {
  expect(sent).toEqual([{ method: "GET", key: manifestKeyOf(id) }]);
}

beforeEach(() => {
  resetR2();
  forgetMemoryCache();
  sent.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  resetR2();
});

describe("R2 watchlist cache", () => {
  it("round-trips a compressed catalog and de-duplicates repeated items", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const id = watchlistId();
    const cachedAt = new Date("2026-08-26T10:00:00.000Z");

    const meta = { ...MOVIE, enrichedAt: "2026-08-20T00:00:00.000Z" };
    await writeCachedList(id, { metas: [meta, { ...meta }] }, cachedAt);
    vi.setSystemTime(Date.now() + 61_000);
    const cached = await getCachedList(id);
    expect(cached?.data).toEqual({ metas: [meta] });
    expect(cached?.cachedAt).toEqual(cachedAt);
    expect(cached?.generation).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(r2Objects.size).toBe(2);
    expect([...r2Objects.keys()]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/manifest\.json$/u),
        expect.stringMatching(/generations\/.+\.json\.gz$/u),
      ]),
    );
  });

  it("reads sorted per-type genres from a cold manifest without loading the catalog", async () => {
    const id = watchlistId();
    await writeCachedList(id, {
      metas: [
        { ...MOVIE, genres: ["Drama", "Action", "Drama", "", "  "] },
        { ...MOVIE, type: "series", genres: ["Comedy", "Drama"] },
      ],
    });
    forgetMemoryCache();
    sent.length = 0;
    for (const key of keysContaining("/generations/")) r2Unreadable.add(key);

    expect(await getCachedListSummary(id)).toEqual({
      movie: ["Action", "Drama"],
      series: ["Comedy", "Drama"],
    });
    expectOnlyManifestRead(id);
  });

  it("keeps legacy catalogs readable and adds their summary on refresh", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    const key = `watchlists/${id}/manifest.json`;
    const manifest = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(r2Objects.get(key) ?? ""));
    delete manifest.genres;
    r2Objects.set(key, JSON.stringify(manifest));
    forgetMemoryCache();
    sent.length = 0;
    expect(await getCachedListSummary(id)).toBeNull();
    expect(sent).toHaveLength(1);
    expect((await getCachedList(id))?.data.metas).toEqual([MOVIE]);
    await writeCachedList(id, { metas: [MOVIE] });
    expect(await getCachedListSummary(id)).toEqual(DRAMA_SUMMARY);
  });

  it("returns no summary for missing, deleted, or unreadable manifests", async () => {
    expect(await getCachedListSummary(watchlistId())).toBeNull();
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    await deleteCachedList(id);
    expect(await getCachedListSummary(id)).toBeNull();
    const unreadable = watchlistId();
    r2Unreadable.add(manifestKeyOf(unreadable));
    const errorSpy = vi.spyOn(console, "error");
    expect(await getCachedListSummary(unreadable)).toBeNull();
    errorSpy.mockRestore();
  });

  it("finds a meta in a cached watchlist and keeps types separate", async () => {
    const id = watchlistId();
    const series: StremioMeta = { ...MOVIE, type: "series", name: "Series" };
    await writeCachedList(id, { metas: [MOVIE, series] });

    expect(await findCachedMeta(id, "movie", MOVIE.id)).toEqual(MOVIE);
    expect(await findCachedMeta(id, "series", MOVIE.id)).toEqual(series);
    expect(await findCachedMeta(id, "movie", "tt9999999")).toBeNull();
  });

  it("uses the manifest index to avoid reading catalog blobs on a meta miss", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    forgetMemoryCache();
    sent.length = 0;

    expect(await findCachedMeta(id, "movie", "tt9999999")).toBeNull();
    expectOnlyManifestRead(id);
  });

  it("treats R2 read failures as cache misses", async () => {
    const id = watchlistId();
    const errorSpy = vi.spyOn(console, "error");
    r2Unreadable.add(manifestKeyOf(id));

    expect(await getCachedList(id)).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      `Failed to read R2 cache for ${id}:`,
      expect.any(Error),
    );
  });

  it("keeps the previous object when an overwrite fails", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    r2Unwritable.add(`watchlists/${id}/generations/`);

    await expect(writeCachedList(id, { metas: [GODFATHER] })).rejects.toThrow(
      "AccessDenied",
    );

    r2Unwritable.clear();
    expect((await getCachedList(id))?.data.metas).toEqual([MOVIE]);
  });

  it("keeps the previous manifest when the atomic switch fails", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    r2Unwritable.add(manifestKeyOf(id));

    await expect(writeCachedList(id, { metas: [GODFATHER] })).rejects.toThrow(
      "AccessDenied",
    );

    r2Unwritable.clear();
    expect((await getCachedList(id))?.data.metas).toEqual([MOVIE]);
    expect(r2Objects.size).toBe(3);
    expect(await getCachedListSummary(id)).toEqual(DRAMA_SUMMARY);
  });

  it("keeps the previous generation readable after replacement", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    const previousCatalogKey = [...r2Objects.keys()].find((key) =>
      key.includes("/generations/"),
    );

    await writeCachedList(id, { metas: [GODFATHER] });

    expect(previousCatalogKey).toBeDefined();
    expect(r2Objects.has(requiredKey(previousCatalogKey))).toBe(true);
    expect(r2Objects.size).toBe(3);
  });

  it.each(["delete", "empty refresh"])(
    "does not delete a concurrently replaced manifest during %s",
    async (action) => {
      const id = watchlistId();
      await writeCachedList(id, { metas: [MOVIE] });
      const previousObjects = snapshot();
      await writeCachedList(id, { metas: [GODFATHER] });
      const replacementObjects = snapshot();
      const replaced = [...replacementObjects.keys()].filter(
        (key) =>
          key.endsWith("/manifest.json") ||
          (key.includes("/generations/") && !previousObjects.has(key)),
      );
      expect(replaced).toHaveLength(2);

      restore(previousObjects);
      forgetMemoryCache();
      r2Puts.before = (key) => {
        if (key !== manifestKeyOf(id)) return;
        r2Puts.before = null;
        for (const replacedKey of replaced) {
          const bytes = replacementObjects.get(replacedKey);
          if (bytes) putR2Bytes(replacedKey, bytes);
        }
      };

      if (action === "delete") await deleteCachedList(id);
      else
        expect(
          await writeCachedList(
            id,
            { metas: [] },
            undefined,
            undefined,
            undefined,
            undefined,
            { onlyUpdateExisting: true },
          ),
        ).toBeNull();

      expect((await getCachedList(id))?.data.metas).toEqual([GODFATHER]);
      expect(r2Objects.size).toBe(3);
    },
  );

  it("keeps a local replacement cached when it follows the tombstone", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    afterNextManifestWrite(id, () =>
      writeCachedList(id, { metas: [GODFATHER] }).then(() => undefined),
    );

    await deleteCachedList(id);
    r2Unreadable.add(manifestKeyOf(id));

    expect((await getCachedList(id))?.data.metas).toEqual([GODFATHER]);
  });

  it("refreshes a stale manifest when its generation is missing", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    const staleObjects = snapshot();

    r2Objects.clear();
    await writeCachedList(id, { metas: [GODFATHER] });
    const replacementObjects = snapshot();
    forgetMemoryCache();

    restore(staleObjects);
    expect(await findCachedMeta(id, "movie", "tt9999999")).toBeNull();

    restore(replacementObjects);
    expect((await getCachedList(id))?.data.metas).toEqual([GODFATHER]);
  });

  it("misses for a List that now reads another Source list", async () => {
    const id = watchlistId();
    const top = { provider: "imdb", sourceRef: "imdb:top-rated-movies" };
    const popular = { provider: "imdb", sourceRef: "imdb:most-popular-movies" };
    await writeCachedList(id, { metas: [MOVIE] }, new Date(), top);

    expect((await getCachedList(id, top))?.data.metas).toEqual([MOVIE]);
    expect(await getCachedList(id, popular)).toBeNull();
    expect(await getCachedListSummary(id, popular)).toBeNull();
    expect(await getCachedListSummary(id, top)).toEqual(DRAMA_SUMMARY);
  });

  it("serves a cache written without a source to any Source list", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });

    expect(
      (await getCachedList(id, { provider: "imdb", sourceRef: "ls1" }))?.data
        .metas,
    ).toEqual([MOVIE]);
  });

  it("invalidates the cache and deletes its current and previous catalogs", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    await writeCachedList(id, { metas: [GODFATHER] });
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(2);

    await deleteCachedList(id);

    expect(await getCachedList(id)).toBeNull();
    expect(
      [...r2Objects.keys()].filter((key) =>
        key.startsWith(`watchlists/${id}/`),
      ),
    ).toEqual([`watchlists/${id}/manifest.json`]);
  });

  it("keeps at most 2 generation objects across N refreshes and keeps reads working", async () => {
    const id = watchlistId();
    for (let i = 1; i <= 6; i++) {
      const meta: StremioMeta = {
        ...MOVIE,
        id: `tt${String(i).padStart(7, "0")}`,
        name: `Movie ${i}`,
      };
      await writeCachedList(id, { metas: [meta] });
      const generations = keysContaining(`watchlists/${id}/generations/`);
      expect(generations.length).toBeLessThanOrEqual(2);
      forgetMemoryCache();
      expect((await getCachedList(id))?.data.metas).toEqual([meta]);
    }
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(2);
  });

  it("serves a reader holding an older manifest in memory across 1 and 2+ refreshes", async () => {
    const id = watchlistId();
    const third: StremioMeta = {
      ...MOVIE,
      id: "tt0071562",
      name: "The Godfather Part II",
    };

    await writeCachedList(id, { metas: [MOVIE] });
    const v1Objects = snapshot();

    forgetMemoryCache();
    expect(await getCachedListSummary(id)).toEqual(DRAMA_SUMMARY);

    await writeCachedList(id, { metas: [GODFATHER] });
    const v2Objects = snapshot();
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(2);

    restore(v1Objects);
    forgetMemoryCache();
    expect(await getCachedListSummary(id)).toEqual(DRAMA_SUMMARY);
    restore(v2Objects);
    expect((await getCachedList(id))?.data.metas).toEqual([MOVIE]);

    await writeCachedList(id, { metas: [third] });
    const v3Objects = snapshot();
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(2);

    restore(v1Objects);
    forgetMemoryCache();
    expect(await getCachedListSummary(id)).toEqual(DRAMA_SUMMARY);
    restore(v3Objects);
    expect((await getCachedList(id))?.data.metas).toEqual([third]);
  });

  it("never leaves a dangling manifest when two instances refresh concurrently", async () => {
    const id = watchlistId();
    const third: StremioMeta = {
      ...MOVIE,
      id: "tt0071562",
      name: "The Godfather Part II",
    };
    await writeCachedList(id, { metas: [MOVIE] });

    let interleaved = false;
    r2Puts.before = async (key) => {
      if (interleaved || key !== manifestKeyOf(id)) return;
      interleaved = true;
      r2Puts.before = null;
      await writeCachedList(id, { metas: [GODFATHER] });
    };

    await writeCachedList(id, { metas: [third] });

    const generations = keysContaining(`watchlists/${id}/generations/`);
    expect(generations).toHaveLength(2);
    forgetMemoryCache();
    const cached = await getCachedList(id);
    expect(cached?.data.metas).toEqual([third]);
  });

  it("reuses a concurrent instance's identical generation and cleans up its own unused upload", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });

    let interleaved = false;
    r2Puts.before = async (key) => {
      if (interleaved || key !== manifestKeyOf(id)) return;
      interleaved = true;
      r2Puts.before = null;
      await writeCachedList(id, { metas: [GODFATHER] });
    };

    await writeCachedList(id, { metas: [GODFATHER] });

    const generations = keysContaining(`watchlists/${id}/generations/`);
    expect(generations).toHaveLength(2);
    forgetMemoryCache();
    expect((await getCachedList(id))?.data.metas).toEqual([GODFATHER]);
  });

  it("never leaves a dangling pointer when markCachedListStale races refreshes or deletes", async () => {
    const id = watchlistId();
    const third: StremioMeta = {
      ...MOVIE,
      id: "tt0071562",
      name: "The Godfather Part II",
    };

    await writeCachedList(id, { metas: [MOVIE] });
    const v1Objects = snapshot();

    await writeCachedList(id, { metas: [GODFATHER] });
    await writeCachedList(id, { metas: [third] });
    const v3Objects = snapshot();

    restore(v1Objects);
    forgetMemoryCache();
    expect(await getCachedListSummary(id)).toEqual(DRAMA_SUMMARY);
    restore(v3Objects);

    await markCachedListStale(id);

    forgetMemoryCache();
    const afterStale = await getCachedList(id);
    expect(afterStale?.data.metas).toEqual([third]);
    expect(afterStale?.cachedAt.getTime()).toBe(0);

    const fourth: StremioMeta = {
      ...MOVIE,
      id: "tt0468569",
      name: "The Dark Knight",
    };
    await writeCachedList(id, { metas: [fourth] });
    let raced = false;
    r2Puts.before = async (key) => {
      if (raced || key !== manifestKeyOf(id)) return;
      raced = true;
      r2Puts.before = null;
      await writeCachedList(id, { metas: [MOVIE] });
    };

    await markCachedListStale(id);

    forgetMemoryCache();
    const afterRacedStale = await getCachedList(id);
    expect(afterRacedStale?.data.metas).toEqual([MOVIE]);
    expect(afterRacedStale?.cachedAt.getTime()).toBe(0);

    await writeCachedList(id, { metas: [GODFATHER] });
    let deleteRaced = false;
    r2Puts.before = async (key) => {
      if (deleteRaced || key !== manifestKeyOf(id)) return;
      deleteRaced = true;
      r2Puts.before = null;
      await deleteCachedList(id);
    };

    await markCachedListStale(id);
    forgetMemoryCache();
    expect(await getCachedList(id)).toBeNull();
  });

  it("does not fail a refresh when deleting an obsolete generation fails", async () => {
    const id = watchlistId();
    const third: StremioMeta = {
      ...MOVIE,
      id: "tt0071562",
      name: "The Godfather Part II",
    };

    await writeCachedList(id, { metas: [MOVIE] });
    const firstGenKey = requiredKey(
      keysContaining(`watchlists/${id}/generations/`)[0],
    );
    await writeCachedList(id, { metas: [GODFATHER] });

    r2Undeletable.add(firstGenKey);
    const errorSpy = vi.spyOn(console, "error");
    try {
      await expect(
        writeCachedList(id, { metas: [third] }),
      ).resolves.toBeDefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to delete obsolete R2 catalog generation",
        ),
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }

    forgetMemoryCache();
    expect((await getCachedList(id))?.data.metas).toEqual([third]);
  });

  it("uploads a new generation when Titles were enriched again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    vi.setSystemTime(start);
    const id = watchlistId();
    const gen1 = await writeCachedList(
      id,
      { metas: [{ ...MOVIE, enrichedAt: new Date(start).toISOString() }] },
      new Date(start),
    );

    const later = start + 10 * 60_000;
    vi.setSystemTime(later);
    r2Puts.count = 0;
    const gen2 = await writeCachedList(
      id,
      { metas: [{ ...MOVIE, enrichedAt: new Date(later).toISOString() }] },
      new Date(later),
    );
    expect(gen2).not.toBe(gen1);
    expect(r2Puts.count).toBe(2);
    forgetMemoryCache();
    expect((await getCachedList(id))?.data.metas[0]?.enrichedAt).toBe(
      new Date(later).toISOString(),
    );
  });

  it("reuses unchanged generations for one day, uploads on change, and re-uploads after one day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    vi.setSystemTime(start);
    const id = watchlistId();

    r2Puts.count = 0;
    r2Deletes.count = 0;
    const gen1 = await writeCachedList(id, { metas: [MOVIE] }, new Date(start));
    expect(r2Puts.count).toBe(2);
    expect(r2Deletes.count).toBe(0);

    const t2 = start + 10 * 60_000;
    vi.setSystemTime(t2);
    r2Puts.count = 0;
    r2Deletes.count = 0;
    const gen2 = await writeCachedList(id, { metas: [MOVIE] }, new Date(t2));
    expect(gen2).toBe(gen1);
    expect(r2Puts.count).toBe(1);
    expect(r2Deletes.count).toBe(0);
    forgetMemoryCache();
    const afterReuse = await getCachedList(id);
    expect(afterReuse?.cachedAt.getTime()).toBe(t2);
    expect(afterReuse?.data.metas).toEqual([MOVIE]);

    const t3 = start + GENERATION_MAX_REUSE_AGE_MS + 60_000;
    vi.setSystemTime(t3);
    r2Puts.count = 0;
    r2Deletes.count = 0;
    const gen3 = await writeCachedList(id, { metas: [MOVIE] }, new Date(t3));
    expect(gen3).not.toBe(gen1);
    expect(r2Puts.count).toBe(2);
    expect(r2Deletes.count).toBe(0);
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(2);

    const t4 = t3 + 10 * 60_000;
    vi.setSystemTime(t4);
    r2Puts.count = 0;
    r2Deletes.count = 0;
    const gen4 = await writeCachedList(
      id,
      { metas: [GODFATHER] },
      new Date(t4),
    );
    expect(gen4).not.toBe(gen3);
    expect(r2Puts.count).toBe(2);
    expect(r2Deletes.count).toBe(1);
    expect(keysContaining(`watchlists/${id}/generations/`)).toHaveLength(2);
    forgetMemoryCache();
    expect((await getCachedList(id))?.data.metas).toEqual([GODFATHER]);
  });
});

describe("private cache ownership", () => {
  async function writePrivate() {
    const account = seedAccount();
    seedConnection(account.id, "trakt");
    const connection = await getConnectionAccess(account.id, "trakt");
    if (!connection) throw new Error("Expected seeded Connection");
    const id = watchlistId();
    const write = () =>
      writeCachedList(
        id,
        { metas: [MOVIE] },
        new Date(),
        TRAKT_WATCHLIST,
        connection.identity,
      );
    await write();
    return { accountId: account.id, id, write };
  }

  it("rejects every cached view after disconnect, even with warm memory", async () => {
    const { id } = await writePrivate();
    expect((await getCachedList(id, TRAKT_WATCHLIST))?.data.metas).toEqual([
      MOVIE,
    ]);
    db.getTable("connections").splice(0);
    expect(await getCachedList(id, TRAKT_WATCHLIST)).toBeNull();
    expect(await getCachedListSummary(id, TRAKT_WATCHLIST)).toBeNull();
    expect(
      await findCachedMeta(id, "movie", MOVIE.id, TRAKT_WATCHLIST),
    ).toBeNull();
  });

  it("keeps private cached fallback when only the access token rotates", async () => {
    const { id } = await writePrivate();
    const connection = db.getTable("connections").at(0);
    if (!connection) throw new Error("Expected seeded Connection");
    connection.access_token = encryptSecret("refreshed-token");

    expect((await getCachedList(id, TRAKT_WATCHLIST))?.data.metas).toEqual([
      MOVIE,
    ]);
    expect(await getCachedListSummary(id, TRAKT_WATCHLIST)).not.toBeNull();
    expect(
      await findCachedMeta(id, "movie", MOVIE.id, TRAKT_WATCHLIST),
    ).toEqual(MOVIE);
  });

  it("does not reuse private data from an older authorization", async () => {
    const { accountId, id, write } = await writePrivate();
    await saveConnection(
      accountId,
      "trakt",
      {
        accessToken: "replacement",
        refreshToken: null,
        expiresAt: null,
        scope: null,
      },
      "another-user",
      "https://example.test/callback",
    );
    expect(await getCachedList(id, TRAKT_WATCHLIST)).toBeNull();
    await write();
    expect(
      await findCachedMeta(id, "movie", MOVIE.id, TRAKT_WATCHLIST),
    ).toBeNull();
  });

  it("rebuilds legacy private caches that have no authorization identity", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] }, new Date(), TRAKT_WATCHLIST);
    expect(await getCachedList(id, TRAKT_WATCHLIST)).toBeNull();
    expect(
      await findCachedMeta(id, "movie", MOVIE.id, TRAKT_WATCHLIST),
    ).toBeNull();
  });

  it("coalesces concurrent cold R2 catalog reads while enforcing per-caller authorization", async () => {
    const { accountId, id } = await writePrivate();
    const conn = await getConnectionAccess(accountId, "trakt");
    if (!conn) throw new Error("Expected seeded Connection");
    forgetMemoryCache();
    sent.length = 0;

    const validAuth = {
      accountId,
      byProvider: new Map([
        ["trakt" as const, { authorization: conn.identity.authorization }],
      ]),
    };
    const revokedAuth = {
      accountId,
      byProvider: new Map(),
    };

    const [allowedA, allowedB, denied] = await Promise.all([
      getCachedList(id, TRAKT_WATCHLIST, validAuth),
      getCachedList(id, TRAKT_WATCHLIST, validAuth),
      getCachedList(id, TRAKT_WATCHLIST, revokedAuth),
    ]);

    expect(allowedA?.data.metas).toEqual([MOVIE]);
    expect(allowedB?.data.metas).toEqual([MOVIE]);
    expect(denied).toBeNull();
    expect(
      sent.filter(
        (req) => req.method === "GET" && req.key === manifestKeyOf(id),
      ),
    ).toHaveLength(1);
    expect(
      sent.filter(
        (req) => req.method === "GET" && req.key.includes("/generations/"),
      ),
    ).toHaveLength(1);
  });

  it("coalesces concurrent cold manifest reads across callers without sharing CAS reads or leaking stale state on races", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });
    forgetMemoryCache();
    sent.length = 0;

    const summaries = await Promise.all(
      Array.from({ length: 13 }, () => getCachedListSummary(id)),
    );
    expect(summaries).toHaveLength(13);
    expect(summaries.every((s) => s?.movie[0] === "Drama")).toBe(true);
    expect(
      sent.filter(
        (req) => req.method === "GET" && req.key === manifestKeyOf(id),
      ),
    ).toHaveLength(1);

    forgetMemoryCache();
    sent.length = 0;
    const writeGetPaused = Promise.withResolvers<void>();
    const releaseWriteGet = Promise.withResolvers<void>();
    const key = manifestKeyOf(id);
    server.use(
      http.get(
        `${BUCKET}/${key}`,
        async () => {
          const staleBytes = r2Bytes(key);
          writeGetPaused.resolve();
          await releaseWriteGet.promise;
          if (!staleBytes) return new HttpResponse(null, { status: 404 });
          return new HttpResponse(new Uint8Array(staleBytes), {
            status: 200,
            headers: { ETag: etagOf(staleBytes) },
          });
        },
        { once: true },
      ),
    );

    const pendingReaders = Promise.all([getCachedList(id), getCachedList(id)]);
    await writeGetPaused.promise;
    await writeCachedList(id, { metas: [GODFATHER] });
    releaseWriteGet.resolve();
    const [r1, r2] = await pendingReaders;
    expect(r1?.data.metas).toEqual([GODFATHER]);
    expect(r2?.data.metas).toEqual([GODFATHER]);

    r2Unreadable.add(key);
    expect((await getCachedList(id))?.data.metas).toEqual([GODFATHER]);
    r2Unreadable.delete(key);

    forgetMemoryCache();
    const staleGetPaused = Promise.withResolvers<void>();
    const releaseStaleGet = Promise.withResolvers<void>();
    server.use(
      http.get(
        `${BUCKET}/${key}`,
        async () => {
          const freshBytes = r2Bytes(key);
          staleGetPaused.resolve();
          await releaseStaleGet.promise;
          if (!freshBytes) return new HttpResponse(null, { status: 404 });
          return new HttpResponse(new Uint8Array(freshBytes), {
            status: 200,
            headers: { ETag: etagOf(freshBytes) },
          });
        },
        { once: true },
      ),
    );

    const pendingBeforeStale = getCachedList(id);
    await staleGetPaused.promise;
    await markCachedListStale(id);
    releaseStaleGet.resolve();
    expect((await pendingBeforeStale)?.cachedAt.getTime()).toBe(0);
    r2Unreadable.add(key);
    expect((await getCachedList(id))?.cachedAt.getTime()).toBe(0);
    r2Unreadable.delete(key);

    forgetMemoryCache();
    const deleteGetPaused = Promise.withResolvers<void>();
    const releaseDeleteGet = Promise.withResolvers<void>();
    server.use(
      http.get(
        `${BUCKET}/${key}`,
        async () => {
          const preDeleteBytes = r2Bytes(key);
          deleteGetPaused.resolve();
          await releaseDeleteGet.promise;
          if (!preDeleteBytes) return new HttpResponse(null, { status: 404 });
          return new HttpResponse(new Uint8Array(preDeleteBytes), {
            status: 200,
            headers: { ETag: etagOf(preDeleteBytes) },
          });
        },
        { once: true },
      ),
    );

    const pendingBeforeDelete = Promise.all([
      getCachedList(id),
      getCachedListSummary(id),
    ]);
    await deleteGetPaused.promise;
    await deleteCachedList(id);
    releaseDeleteGet.resolve();
    expect(await pendingBeforeDelete).toEqual([null, null]);
    r2Unreadable.add(key);
    expect(await getCachedList(id)).toBeNull();
    r2Unreadable.delete(key);
  });

  it("validates async catalog decompression on corrupted payloads and avoids duplicate generation upload on CAS retry", async () => {
    const id = watchlistId();
    await writeCachedList(id, { metas: [MOVIE] });

    let interleaved = false;
    sent.length = 0;
    r2Puts.before = async (key) => {
      if (interleaved || key !== manifestKeyOf(id)) return;
      interleaved = true;
      r2Puts.before = null;
      await writeCachedList(id, { metas: [GODFATHER] });
    };
    const third: StremioMeta = {
      ...MOVIE,
      id: "tt0071562",
      name: "The Godfather Part II",
    };
    await writeCachedList(id, { metas: [third] });
    expect(
      sent.filter(
        (req) => req.method === "PUT" && req.key.includes("/generations/"),
      ),
    ).toHaveLength(2);

    const manifest = z
      .object({ catalogKey: z.string() })
      .parse(JSON.parse(r2Objects.get(manifestKeyOf(id)) ?? "{}"));
    putR2Bytes(manifest.catalogKey, Buffer.from("not-valid-gzip"));
    forgetMemoryCache();
    const errorSpy = vi.spyOn(console, "error");
    try {
      expect(await getCachedList(id)).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(
        `Failed to read R2 cache for ${id}:`,
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("refuses createOnly writes after deletion or concurrent creation and serves staged pageMetas only while new", async () => {
    const id = watchlistId();
    const source = { provider: "imdb", sourceRef: "ls123456" };

    expect(await getCachedList(id, source)).toBeNull();
    rememberPageMetas(id, source, [MOVIE]);
    expect(await findCachedMeta(id, "movie", MOVIE.id, source)).toEqual(MOVIE);

    await deleteCachedList(id);
    expect(await findCachedMeta(id, "movie", MOVIE.id, source)).toBeNull();
    expect(
      await writeCachedList(
        id,
        { metas: [MOVIE] },
        new Date(),
        source,
        undefined,
        undefined,
        {
          createOnly: true,
        },
      ),
    ).toBeNull();
    expect(await getCachedList(id, source)).toBeNull();

    const otherId = watchlistId();
    expect(
      await writeCachedList(
        otherId,
        { metas: [MOVIE] },
        new Date(),
        source,
        undefined,
        undefined,
        { createOnly: true },
      ),
    ).not.toBeNull();
    expect(
      await writeCachedList(
        otherId,
        { metas: [GODFATHER] },
        new Date(),
        source,
        undefined,
        undefined,
        { createOnly: true },
      ),
    ).toBeNull();
    expect((await getCachedList(otherId, source))?.data.metas).toEqual([MOVIE]);
  });

  it("skips redundant R2 manifest GET on createOnly for a known-new catalog and clears staged state on 412", async () => {
    const id = watchlistId();
    const source = { provider: "imdb", sourceRef: "ls999001" };

    expect(await getCachedList(id, source)).toBeNull();
    sent.length = 0;
    expect(
      await writeCachedList(
        id,
        { metas: [MOVIE] },
        new Date(),
        source,
        undefined,
        undefined,
        { createOnly: true },
      ),
    ).not.toBeNull();
    expect(
      sent.filter(
        (req) => req.method === "GET" && req.key === manifestKeyOf(id),
      ),
    ).toHaveLength(0);

    const racedId = watchlistId();
    expect(await getCachedList(racedId, source)).toBeNull();
    rememberPageMetas(racedId, source, [MOVIE]);
    r2Puts.before = (key) => {
      if (key !== manifestKeyOf(racedId)) return;
      r2Puts.before = null;
      r2Objects.set(
        manifestKeyOf(racedId),
        JSON.stringify({
          version: 1,
          deleted: true,
          deletedAt: new Date().toISOString(),
        }),
      );
    };
    expect(
      await writeCachedList(
        racedId,
        { metas: [MOVIE] },
        new Date(),
        source,
        undefined,
        undefined,
        { createOnly: true },
      ),
    ).toBeNull();
    expect(await findCachedMeta(racedId, "movie", MOVIE.id, source)).toBeNull();
    expect(await getCachedList(racedId, source)).toBeNull();
  });

  it("retains more than 100 manifests in memory and rejects malformed catalog JSON", async () => {
    const firstId = watchlistId();
    await writeCachedList(firstId, { metas: [MOVIE] });
    for (let i = 0; i < 120; i++) {
      await writeCachedList(watchlistId(), { metas: [MOVIE] });
    }
    sent.length = 0;
    expect(await getCachedListSummary(firstId)).toEqual({
      movie: ["Drama"],
      series: [],
    });
    expect(sent).toHaveLength(0);

    const manifest = z
      .object({ catalogKey: z.string() })
      .parse(JSON.parse(r2Objects.get(manifestKeyOf(firstId)) ?? "{}"));
    for (const invalidMeta of [
      { bad: 1 },
      { ...MOVIE, runtime: 90 },
      { ...MOVIE, description: undefined },
      { ...MOVIE, genres: ["Drama", 42] },
    ]) {
      putR2Bytes(
        manifest.catalogKey,
        gzipSync(
          Buffer.from(JSON.stringify({ version: 1, metas: [invalidMeta] })),
        ),
      );
      forgetMemoryCache();
      const errorSpy = vi.spyOn(console, "error");
      try {
        expect(await getCachedList(firstId)).toBeNull();
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    }
  });
});
