import { http, HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { runContracts } from "../contracts";
import { db, postgrestRequests } from "../../../test/helpers/mock-supabase";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import { FakeTrakt, useTraktApp } from "../../../test/helpers/trakt.test-utils";
import { checkPagination, checkPoster } from "../media-contract";

const server = useMswServer();
const trakt = new FakeTrakt();
const row = (rank: number, imdb: string, tmdb: number, traktId: number) => ({
  rank,
  listed_at: "2026-10-09T09:45:43.000Z",
  type: "movie",
  movie: {
    title: "The Last Laugh",
    year: 1924,
    ids: { trakt: traktId, imdb, tmdb },
  },
});
const LIST = "/lists/37675686/items";
const PAGE_1 = Array.from({ length: 250 }, (_, i) =>
  row(i + 1, `tt${String(73198 + i).padStart(7, "0")}`, 44012 + i, 29756 + i),
);
const TMDB = "https://api.themoviedb.org/3/find/tt0111161";
const CDN = "https://image.tmdb.org/t/p/w500/9cqNxx0GxF0bflZmeSMuL5tnGzr.jpg";
const FIND = {
  movie_results: [{ id: 278, poster_path: "/9cqNxx0GxF0bflZmeSMuL5tnGzr.jpg" }],
  tv_results: [],
};
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

beforeEach(() => {
  trakt.reset();
  db.reset();
  useTraktApp();
  vi.stubEnv("TMDB_API_KEY", "test-key");
  vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
  server.use(trakt.handler);
});
afterEach(() => vi.unstubAllEnvs());

describe("media-contract", () => {
  it("respects the Trakt kill switch", async () => {
    vi.stubEnv("DISABLED_PROVIDERS", "trakt");
    vi.stubEnv("CONTRACT_STREMIO_AUTH_KEY", "");
    const results = await runContracts(["trakt"]);
    expect(results).toContainEqual(
      expect.objectContaining({
        type: "trakt:pagination-contract",
        status: "skipped",
      }),
    );
    expect(trakt.requestsOf(LIST)).toHaveLength(0);
  });

  it("preserves reset classification without returning the upstream message", async () => {
    server.use(
      http.get(
        TMDB,
        () =>
          new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("ECONNRESET sensitive"));
              },
            }),
          ),
      ),
    );
    expect(await runContracts(["imdb"])).toMatchObject([
      { status: "failed", error: "ECONNRESET" },
    ]);
  });

  it("checks Trakt pagination past page 1 and rejects mismatches", async () => {
    trakt.serveItems(LIST, [...PAGE_1, row(264, "tt0015064", 5991, 3420)]);
    await checkPagination();
    expect(trakt.requestsOf(LIST).map((r) => r.query.get("page"))).toEqual([
      "1",
      "2",
    ]);

    for (const [items, error] of [
      [PAGE_1, "incomplete pagination"],
      [[...PAGE_1, row(264, "tt0000001", 1, 1)], "page-2 film missing"],
      [
        [...PAGE_1, row(264, "tt9999999", 5991, 3420)],
        "IMDb identifier mismatch",
      ],
      [
        [...PAGE_1, row(264, "tt0015064", 999, 3420)],
        "TMDB identifier mismatch",
      ],
    ] as const) {
      trakt.serveItems(LIST, [...items]);
      await expect(checkPagination()).rejects.toThrow(error);
    }
    server.use(
      http.get(`https://api.trakt.tv${LIST}`, () =>
        HttpResponse.json(PAGE_1.slice(0, 25), {
          headers: { "X-Visitor-Depth": "25" },
        }),
      ),
    );
    await expect(checkPagination()).rejects.toThrow("visitor capped");
  });

  it("checks uncached TMDB poster bytes on trusted CDN and rejects mismatches", async () => {
    server.use(
      http.get(TMDB, () => HttpResponse.json(FIND)),
      http.get(
        CDN,
        () =>
          new HttpResponse(JPEG, {
            status: 206,
            headers: { "Content-Type": "image/jpeg" },
          }),
      ),
    );
    await checkPoster();
    expect(postgrestRequests).toEqual([]);
    expect(db.getTable("title_posters")).toEqual([]);

    server.use(
      http.get(TMDB, () =>
        HttpResponse.json({ movie_results: [{ poster_path: "/.." }] }),
      ),
    );
    await expect(checkPoster()).rejects.toThrow("missing poster path");

    server.use(http.get(TMDB, () => HttpResponse.json(FIND)));
    server.use(
      http.get(
        CDN,
        () =>
          new HttpResponse("not an image", {
            headers: { "Content-Type": "image/jpeg" },
          }),
      ),
    );
    await expect(checkPoster()).rejects.toThrow("invalid image bytes");
    expect(await runContracts(["imdb"])).toMatchObject([
      { type: "tmdb:poster-contract", status: "failed", transient: true },
    ]);
  });
});
