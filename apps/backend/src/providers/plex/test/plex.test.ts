import { describe, expect, it } from "vite-plus/test";
import {
  parseSourceLink,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import { http, HttpResponse } from "msw";
import { useMswServer } from "../../../test/helpers/msw.test-utils";
import {
  DISCOVER,
  plexReader,
  mediaPages,
  metadataById,
  titleEntries,
} from "../read";
import { remoteOrigin } from "../server";
import { profileSource } from "../community";
import { plexProvider } from "../index";

const server = useMswServer();
const endpoint = DISCOVER + "/library/sections/watchlist/all";
function connection(id: string) {
  return {
    accountId: id,
    provider: "plex",
    authorization: id,
    username: null,
    getAccessToken: async () =>
      JSON.stringify({
        clientId: "00000000-0000-4000-8000-000000000001",
        token: id,
      }),
    reportWorking: async () => {},
    reportRefused: async () => {},
  } as const;
}

describe("Plex source reads", () => {
  it("isolates 16 concurrent lists and stops accurately at the 10,000-title cap", async () => {
    server.use(
      http.get(endpoint, ({ request }) => {
        const account = Number(request.headers.get("X-Plex-Token"));
        const offset = Number(
          new URL(request.url).searchParams.get("X-Plex-Container-Start"),
        );
        const total = account % 2 ? 10_001 : 201;
        const size = Math.min(100, total - offset);
        return HttpResponse.json({
          MediaContainer: {
            totalSize: total,
            size,
            offset,
            Metadata: Array.from({ length: size }, (_, i) => ({
              type: "movie",
              ratingKey: account + "-" + (i + offset),
            })),
          },
        });
      }),
    );
    const results = await Promise.all(
      Array.from({ length: 16 }, async (_, account) => {
        const total = account % 2 ? 10_001 : 201;
        const result = await mediaPages(
          plexReader(connection(String(account))),
          endpoint,
        );
        expect(result.items.map((item) => item.ratingKey)).toEqual(
          Array.from(
            { length: Math.min(total, 10_000) },
            (_, i) => account + "-" + i,
          ),
        );
        return result.complete;
      }),
    );
    expect(results).toEqual(Array.from({ length: 16 }, (_, i) => i % 2 === 0));
  });
  it("truncates oversized responses even if Plex claims the first page is complete", async () => {
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({
          MediaContainer: {
            size: 10001,
            totalSize: 10001,
            Metadata: Array.from({ length: 10001 }, (_, i) => ({
              type: "movie",
              ratingKey: String(i),
            })),
          },
        }),
      ),
    );
    const result = await mediaPages(
      plexReader(connection("oversized")),
      endpoint,
    );
    expect(result.items).toHaveLength(10000);
    expect(result.complete).toBe(false);
  });
  it("does not accept a missing or changing page as a complete refresh", async () => {
    server.use(
      http.get(endpoint, ({ request }) =>
        HttpResponse.json({
          MediaContainer:
            new URL(request.url).searchParams.get("X-Plex-Container-Start") ===
            "0"
              ? {
                  size: 1,
                  totalSize: 2,
                  Metadata: [{ type: "movie", ratingKey: "1" }],
                }
              : { size: 0, totalSize: 1, offset: 1 },
        }),
      ),
    );
    await expect(
      mediaPages(plexReader(connection("mutation")), endpoint),
    ).rejects.toMatchObject({
      reason: "unavailable",
    });
  });
  it("stops a repeated Community cursor and retains playlist order across duplicate episodes", async () => {
    const id = "5e165ad63d4bbb00375a4a3a";
    const get = plexReader(connection("episodes"));
    let pages = 0;
    server.use(
      http.post("https://community.plex.tv/api", () => {
        pages++;
        return HttpResponse.json({
          data: {
            customListBySlug: {
              name: "Ranked",
              metadataItems: {
                nodes: [{ id }],
                pageInfo: { endCursor: "same", hasNextPage: true },
              },
            },
          },
        });
      }),
      http.get(DISCOVER + "/library/metadata/" + id, () =>
        HttpResponse.json({
          MediaContainer: {
            size: 1,
            Metadata: [
              {
                ratingKey: id,
                type: "show",
                Guid: [{ id: "imdb://tt2531336" }],
              },
            ],
          },
        }),
      ),
    );
    const result = await profileSource(get, "test", "lists/abcd-ranked");
    expect(result.complete).toBe(false);
    expect(pages).toBe(2);
    const entries = await titleEntries(get, [
      { ratingKey: "a", type: "episode", grandparentGuid: "plex://show/" + id },
      { ratingKey: "b", type: "movie", Guid: [{ id: "tmdb://872585" }] },
      { ratingKey: "c", type: "season", parentGuid: "plex://show/" + id },
    ]);
    expect(entries.map((e) => e.imdbId ?? e.externalIds?.tmdb?.id)).toEqual([
      "tt2531336",
      872585,
    ]);
  });
  it("reads every available title in a batch when an old history entry has been removed", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => String(i + 1));
    server.use(
      http.get(
        DISCOVER + "/library/metadata/" + ids.join(","),
        ({ request }) => {
          expect(
            new URL(request.url).searchParams.get("X-Plex-Container-Size"),
          ).toBe("50");
          return HttpResponse.json({
            MediaContainer: {
              size: 49,
              totalSize: 49,
              Metadata: ids
                .slice(1)
                .map((ratingKey) => ({ ratingKey, type: "movie" })),
            },
          });
        },
      ),
    );
    const found = await metadataById(
      plexReader(connection("removed-title")),
      ids,
    );
    expect([...found.keys()]).toEqual(ids.slice(1));
  });
  it("isolates a deleted title when Discover refuses the entire metadata batch", async () => {
    server.use(
      http.get(DISCOVER + "/library/metadata/:ids", ({ params }) => {
        const ids = String(params.ids).split(",");
        if (ids.includes("2")) return new HttpResponse(null, { status: 404 });
        return HttpResponse.json({
          MediaContainer: {
            size: ids.length,
            Metadata: ids.map((ratingKey) => ({ ratingKey, type: "movie" })),
          },
        });
      }),
    );
    const found = await metadataById(plexReader(connection("batch-404")), [
      "1",
      "2",
      "3",
      "4",
    ]);
    expect([...found.keys()]).toEqual(["1", "3", "4"]);
  });
  it("recognizes the Community response after an owner deletes a custom list", async () => {
    server.use(
      http.post("https://community.plex.tv/api", () =>
        HttpResponse.json({
          errors: [{ message: "Custom list not found or access denied" }],
          data: null,
        }),
      ),
    );
    await expect(
      plexProvider.fetchSource("users/test/lists/abcd", {
        connection: connection("removed-list"),
      }),
    ).rejects.toMatchObject({ reason: "not_found" });
  });

  it("still discovers server libraries and playlists when Community and collections fail", async () => {
    const origin = "https://8-8-8-8." + "a".repeat(32) + ".plex.direct:8443";
    server.use(
      http.post(
        "https://community.plex.tv/api",
        () => new HttpResponse(null, { status: 503 }),
      ),
      http.get("https://plex.tv/api/v2/resources", () =>
        HttpResponse.json([
          {
            name: "Server",
            clientIdentifier: "server",
            provides: "server",
            accessToken: "server-token",
            connections: [{ uri: origin, relay: false, local: false }],
          },
        ]),
      ),
      http.get(origin + "/identity", () =>
        HttpResponse.json({ MediaContainer: { machineIdentifier: "server" } }),
      ),
      http.get(origin + "/library/sections", () =>
        HttpResponse.json({
          MediaContainer: {
            Directory: [{ key: "1", type: "movie", title: "Movies" }],
          },
        }),
      ),
      http.get(
        origin + "/library/sections/1/collections",
        () => new HttpResponse(null, { status: 503 }),
      ),
      http.get(origin + "/playlists", () =>
        HttpResponse.json({
          MediaContainer: {
            size: 1,
            Metadata: [
              {
                ratingKey: "6",
                type: "playlist",
                playlistType: "video",
                title: "Movie night",
              },
            ],
          },
        }),
      ),
    );
    const discover = () =>
      plexProvider.listConnectionSources?.({
        ...connection("partial-discovery"),
        username: "test",
      });
    expect((await discover())?.map((l) => l.ref)).toEqual([
      "servers/server/library/1",
      "servers/server/playlist/6",
    ]);
    server.use(
      http.get(
        origin + "/library/sections",
        () => new HttpResponse(null, { status: 503 }),
      ),
    );
    expect((await discover())?.map((l) => l.ref)).toEqual([
      "servers/server/playlist/6",
    ]);
  });

  it("accepts only secure remote Plex routes and requires the viewer's Connection", async () => {
    const suffix = "." + "a".repeat(32) + ".plex.direct:8443";
    expect(remoteOrigin("https://8-8-8-8" + suffix)).toBe(
      "https://8-8-8-8" + suffix,
    );
    for (const url of [
      "https://127-0-0-1" + suffix,
      "https://10-1-2-3" + suffix,
      "https://100-64-0-1" + suffix,
      "http://8-8-8-8" + suffix,
      "https://example.com",
    ])
      expect(remoteOrigin(url)).toBeNull();
    const link = parseSourceLink(
      "https://watch.plex.tv/u/Plex/lists/Twc8-festivus-for-the-rest-of-us?metricsOrigin=userProfile",
    );
    if (!link) throw new Error("Unrecognized Plex list");
    expect(link.provider).toBe("plex");
    expect(sourceRequiresConnection("plex", link.sourceRef)).toBe(true);
    await expect(
      plexProvider.fetchSource(link.sourceRef, { connection: null }),
    ).rejects.toMatchObject({ reason: "needs_connection" });
  });
});
