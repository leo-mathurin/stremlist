import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { ProviderServerError } from "../http";
import { imdbProvider } from "../imdb";
import { SourceUnavailableError } from "../types";

const ctx = { connection: null };

const graphqlRequest = z.object({
  operationName: z.string(),
  query: z.string(),
  variables: z.record(z.string(), z.unknown()),
});

const server = useMswServer();

function ratedTitle(id: string, date: string, type = "Movie") {
  return {
    node: {
      title: {
        id,
        titleText: { text: `Title ${id}` },
        titleType: { text: type },
        userRating: { date },
      },
    },
  };
}

const FORBIDDEN = {
  data: { advancedTitleSearch: null },
  errors: [
    {
      message: "Requested users ratings are private",
      extensions: { code: "FORBIDDEN" },
    },
  ],
};

function serve(...responses: Record<string, unknown>[]) {
  const requests: z.infer<typeof graphqlRequest>[] = [];
  server.use(
    http.post(IMDB_GRAPHQL, async ({ request }) => {
      requests.push(graphqlRequest.parse(await request.json()));
      const next = responses.shift();
      if (!next) throw new Error("Unexpected IMDb request");
      return HttpResponse.json(next);
    }),
  );
  return requests;
}

describe("imdbProvider ratings", () => {
  it("validates public ratings with one small page and keeps the suffix", async () => {
    const requests = serve({ data: { advancedTitleSearch: { total: 3 } } });

    await expect(
      imdbProvider.validateSource("ur1000000/ratings", ctx),
    ).resolves.toEqual({ ok: true, ref: "ur1000000/ratings" });
    expect(requests).toHaveLength(1);
    expect(requests[0].operationName).toBe("ValidateRatings");
    expect(requests[0].query).toContain("first: 1");
    expect(requests[0].variables).toEqual({ userId: "ur1000000" });
  });

  it.each([
    ["not_found", "a missing user", { data: { predefinedList: null } }],
    [
      "private",
      "a user whose watchlist is also private",
      {
        data: { predefinedList: null },
        errors: [
          { message: "Permission denied", extensions: { code: "FORBIDDEN" } },
        ],
      },
    ],
    [
      "private",
      "a user with a public watchlist",
      {
        data: {
          predefinedList: { id: "ls1", visibility: { id: "PUBLIC" } },
        },
      },
    ],
  ])(
    "refuses refused ratings as %s for %s",
    async (reason, _case, watchlist) => {
      const requests = serve(FORBIDDEN, watchlist);

      await expect(
        imdbProvider.validateSource("ur12345678/ratings", ctx),
      ).resolves.toEqual({ ok: false, reason });
      expect(requests.map((request) => request.operationName)).toEqual([
        "ValidateRatings",
        "ValidateWatchlist",
      ]);
      expect(requests[1].variables).toEqual({ urConst: "ur12345678" });
    },
  );

  it("throws on a failed search instead of calling the user missing", async () => {
    serve({
      data: { advancedTitleSearch: null },
      errors: [
        {
          message: "GraphQL request failed",
          extensions: { code: "SERVICE_UNAVAILABLE_ERROR" },
        },
      ],
    });

    const check = imdbProvider.validateSource("ur1000000/ratings", ctx);

    await expect(check).rejects.toBeInstanceOf(ProviderServerError);
    await expect(check).rejects.toThrow(
      /IMDb GraphQL error \(SERVICE_UNAVAILABLE_ERROR: GraphQL request failed\)/,
    );
  });

  it("reads the ratings oldest first, dated by the rating", async () => {
    const requests = serve({
      data: {
        advancedTitleSearch: {
          total: 3,
          pageInfo: { hasNextPage: false, endCursor: null },
          edges: [
            ratedTitle("tt0000003", "2026-03-01T00:00:00.000Z"),
            ratedTitle("tt0000002", "2026-02-01T00:00:00.000Z", "TV Series"),
            ratedTitle("tt0000001", "2026-01-01T00:00:00.000Z"),
          ],
        },
      },
    });

    const { entries, complete } = await imdbProvider.fetchSource(
      "ur1000000/ratings",
      ctx,
    );

    expect(complete).toBe(true);
    expect(
      entries.map(({ imdbId, addedAt, meta }) => [imdbId, addedAt, meta?.type]),
    ).toEqual([
      ["tt0000001", "2026-01-01T00:00:00.000Z", "movie"],
      ["tt0000002", "2026-02-01T00:00:00.000Z", "series"],
      ["tt0000003", "2026-03-01T00:00:00.000Z", "movie"],
    ]);
    expect(requests[0].operationName).toBe("UserRatings");
    expect(requests[0].query).toContain("userRating(userId: $userId)");
    expect(requests[0].query).toContain("SINGLE_USER_RATING_DATE");
    expect(requests[0].variables).toMatchObject({ userId: "ur1000000" });
  });

  it("reads private ratings as a private Source list", async () => {
    serve(FORBIDDEN);

    const read = imdbProvider.fetchSource("ur12345678/ratings", ctx);

    await expect(read).rejects.toBeInstanceOf(SourceUnavailableError);
    await expect(read).rejects.toMatchObject({ reason: "private" });
  });

  it("keeps a failed search out of the Source list problems and marks server errors", async () => {
    serve({
      data: { advancedTitleSearch: null },
      errors: [
        {
          message: "GraphQL request failed",
          extensions: { code: "SERVICE_UNAVAILABLE_ERROR" },
        },
      ],
    });

    const read = imdbProvider.fetchSource("ur1000000/ratings", ctx);

    await expect(read).rejects.toBeInstanceOf(ProviderServerError);
    await expect(read).rejects.toThrow(
      /IMDb GraphQL error \(SERVICE_UNAVAILABLE_ERROR: GraphQL request failed\)/,
    );
    await expect(read).rejects.not.toBeInstanceOf(SourceUnavailableError);
  });

  it("keeps schema GraphQL errors as plain errors instead of server outages", async () => {
    serve({
      data: { advancedTitleSearch: null },
      errors: [
        {
          message: "Cannot query field userRating",
          extensions: { code: "GRAPHQL_VALIDATION_FAILED" },
        },
      ],
    });

    const read = imdbProvider.fetchSource("ur1000000/ratings", ctx);

    await expect(read).rejects.toThrow(
      /IMDb GraphQL error \(GRAPHQL_VALIDATION_FAILED: Cannot query field userRating\)/,
    );
    await expect(read).rejects.not.toBeInstanceOf(ProviderServerError);
    await expect(read).rejects.not.toBeInstanceOf(SourceUnavailableError);
  });

  it("still reads a bare user ID as the watchlist", async () => {
    const requests = serve({
      data: {
        predefinedList: {
          id: "ls1",
          visibility: { id: "PUBLIC" },
          titleListItemSearch: { total: 0, edges: [] },
        },
      },
    });

    await imdbProvider.fetchSource("ur1000000", ctx);

    expect(requests[0].operationName).toBe("WatchListPage");
  });
});

describe("imdbProvider lists of people", () => {
  const people = { id: "ls000005354", visibility: { id: "PUBLIC" } };

  it("refuses the link of a list of people", async () => {
    serve({ data: { list: { ...people, listType: { id: "PEOPLE" } } } });

    await expect(imdbProvider.validateSource(people.id, ctx)).resolves.toEqual({
      ok: false,
      reason: "not_titles",
    });
  });

  it.each([undefined, { reverse: true }])(
    "says that a saved list of people holds no Titles (first page: %o)",
    async (firstPage) => {
      serve({
        data: {
          list: {
            ...people,
            listType: { id: "PEOPLE" },
            titleListItemSearch: null,
          },
        },
        errors: [
          {
            message: `${people.id} is not a Titles list`,
            path: ["list", "titleListItemSearch"],
            extensions: { code: "GRAPHQL_VALIDATION_FAILED" },
          },
        ],
      });

      await expect(
        imdbProvider.fetchSource(people.id, { ...ctx, firstPage }),
      ).rejects.toMatchObject({ reason: "not_titles" });
    },
  );
});

describe("imdbProvider freshness", () => {
  it("refreshes watchlists, lists and ratings after 10 minutes, charts after 6 hours", () => {
    const freshness = (ref: string) => imdbProvider.freshnessFor?.(ref);
    expect(freshness("ur12345678")).toBe(10 * 60_000);
    expect(freshness("ur12345678/ratings")).toBe(10 * 60_000);
    expect(freshness("ls012345678")).toBe(10 * 60_000);
    expect(freshness("imdb:most-popular-movies")).toBe(6 * 60 * 60_000);
  });
});
