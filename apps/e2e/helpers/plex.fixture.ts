import { strict as assert } from "node:assert";
import type { FixtureRequest } from "./fetch.fixture.js";
import { graphql, unsupported } from "./fetch.fixture.js";
import { isRecord } from "./json.js";

const token = "fixture-plex-access";
const movie = {
  ratingKey: "111111111111111111111111",
  type: "movie",
  title: "The Shawshank Redemption",
  Guid: [{ id: "imdb://tt0111161" }],
};
const secondMovie = {
  ratingKey: "333333333333333333333333",
  type: "movie",
  title: "Spirited Away",
  Guid: [{ id: "imdb://tt0245429" }],
};
const show = {
  ratingKey: "222222222222222222222222",
  type: "show",
  title: "Breaking Bad",
  Guid: [{ id: "imdb://tt0903747" }],
};

function authenticated(request: Request) {
  assert.equal(request.headers.get("X-Plex-Token"), token);
}

const serverHost = "8-8-8-8.0123456789abcdef0123456789abcdef.plex.direct";

function mediaRows(rows: unknown[]) {
  return Response.json({
    MediaContainer: { size: rows.length, Metadata: rows },
  });
}

export const plexHosts = {
  "plex.tv": ({ request, url, body }: FixtureRequest) => {
    switch (request.method + " " + url.pathname) {
      case "POST /api/v2/pins":
        assert.deepEqual(body, { strong: "true" });
        return Response.json({ id: 12, code: "fixture-pin" });
      case "GET /api/v2/pins/12":
        assert.equal(url.searchParams.get("code"), "fixture-pin");
        return Response.json({ authToken: token });
      case "GET /api/v2/user":
        authenticated(request);
        return Response.json({ username: "fixture-user" });
      case "GET /api/v2/resources":
        authenticated(request);
        return Response.json([
          {
            name: "Cinema",
            clientIdentifier: "fixture-server",
            provides: "server",
            accessToken: "fixture-server-token",
            connections: [
              { uri: "https://" + serverHost, local: false, relay: true },
            ],
          },
        ]);
      case "DELETE /api/v2/users/signout":
        authenticated(request);
        return new Response(null, { status: 204 });
      default:
        return unsupported(request, "Unexpected Plex account request");
    }
  },
  "discover.provider.plex.tv": ({ request, url }: FixtureRequest) => {
    authenticated(request);
    assert.equal(request.method, "GET");
    assert.equal(url.searchParams.get("includeGuids"), "1");
    const rows =
      url.pathname === "/library/sections/watchlist/all"
        ? [movie, show]
        : url.pathname === "/library/metadata/" + show.ratingKey
          ? [show]
          : unsupported(request, "Unexpected Plex Discover source");
    return mediaRows(rows);
  },
  [serverHost]: ({ request, url }: FixtureRequest) => {
    assert.equal(request.headers.get("X-Plex-Token"), "fixture-server-token");
    assert.equal(request.method, "GET");
    switch (url.pathname) {
      case "/identity":
        return Response.json({
          MediaContainer: { machineIdentifier: "fixture-server" },
        });
      case "/library/sections":
        return Response.json({
          MediaContainer: {
            Directory: [{ key: "1", title: "Movies", type: "movie" }],
          },
        });
      case "/library/sections/1/collections":
        return mediaRows([
          { ratingKey: "2", title: "Drama", type: "collection" },
        ]);
      case "/playlists":
        return mediaRows([
          {
            ratingKey: "3",
            title: "Weekend",
            type: "playlist",
            playlistType: "video",
          },
        ]);
      case "/library/sections/1/all":
        return mediaRows([movie, secondMovie]);
      case "/library/collections/2/children":
        return mediaRows([movie]);
      case "/playlists/3/items":
        return mediaRows([show]);
      default:
        return unsupported(request, "Unexpected Plex server request");
    }
  },
  "community.plex.tv": ({ request, body, url }: FixtureRequest) => {
    authenticated(request);
    assert.equal(request.method, "POST");
    assert.equal(url.pathname, "/api");
    const { query, variables } = graphql(body, isRecord);
    const pageInfo = { hasNextPage: false, endCursor: null };
    if (query.includes("customLists(") && variables.u === "fixture-user") {
      return Response.json({
        data: { userV2: { customLists: { nodes: [], pageInfo } } },
      });
    }
    if (
      query.includes("customListBySlug(") &&
      variables.u === "friend" &&
      variables.s === "Ab12"
    ) {
      return Response.json({
        data: {
          customListBySlug: {
            name: "Weekend series",
            metadataItems: { nodes: [{ id: show.ratingKey }], pageInfo },
          },
        },
      });
    }
    return unsupported(request, "Unexpected Plex Community list");
  },
};
