import {
  CONNECTION_SOURCES,
  describeSourceRef,
  listTypeOf,
  sourceRequiresConnection,
  sourceTitle,
} from "@stremlist/shared/providers";
import { sourceHasAddedDates } from "@stremlist/shared/list-merge";
import { sourcePageUrl } from "@stremlist/shared/source-pages";
import { randomUUID } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import {
  bingersId,
  FakeBingers,
  type FakeTitle,
  useBingersApp,
} from "../../test/helpers/bingers.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { bingersProvider } from "../bingers";
import type { ConnectionAccess } from "../types";
import {
  ActionRefusedError,
  SourceUnavailableError,
  UnknownTitleError,
} from "../types";

const server = useMswServer();
const bingers = new FakeBingers();

const DUNE: FakeTitle = {
  id: bingersId(1),
  kind: "movie",
  title: "Dune: Part Two",
  year: 2024,
  imdb: "tt15239678",
  tmdb: "693134",
};
const BREAKING_BAD: FakeTitle = {
  id: bingersId(2),
  kind: "show",
  title: "Breaking Bad",
  year: 2008,
  imdb: "tt0903747",
  tmdb: "1396",
};
const SEVERANCE: FakeTitle = {
  id: bingersId(3),
  kind: "show",
  title: "Severance",
  year: 2022,
  imdb: "tt11280740",
  tmdb: "95396",
};
const INCEPTION: FakeTitle = {
  id: bingersId(4),
  kind: "movie",
  title: "Inception",
  year: 2010,
  imdb: "tt1375666",
  tmdb: "27205",
};
const THE_WIRE: FakeTitle = {
  id: bingersId(5),
  kind: "show",
  title: "The Wire",
  year: 2002,
  imdb: "tt0306414",
  tmdb: "1438",
};
const NEW_SHOW: FakeTitle = {
  id: bingersId(6),
  kind: "show",
  title: "New Show",
  year: 2026,
  imdb: "tt99000001",
  tmdb: "999001",
};
const STOPPED: FakeTitle = {
  id: bingersId(7),
  kind: "show",
  title: "Given Up",
  year: 2019,
  imdb: "tt99000002",
  tmdb: "999002",
};
const LATER: FakeTitle = {
  id: bingersId(8),
  kind: "show",
  title: "Parked",
  year: 2020,
  imdb: "tt99000003",
  tmdb: "999003",
};
const FRESH: FakeTitle = {
  id: bingersId(10),
  kind: "show",
  title: "Just Out",
  year: 2026,
  imdb: "tt99000004",
  tmdb: "999004",
};
const NO_IMDB: FakeTitle = {
  id: bingersId(9),
  kind: "movie",
  title: "Only on TMDB",
  year: 2026,
  tmdb: "424242",
};

function connection() {
  const access = {
    accountId: "sl_testaccount0000000000",
    provider: "bingers",
    username: "leo",
    authorization: randomUUID(),
    refused: 0,
    getAccessToken: () => Promise.resolve("bingers-token"),
    reportRefused: () => {
      access.refused += 1;
      return Promise.resolve();
    },
    reportWorking: () => Promise.resolve(),
  } satisfies ConnectionAccess & { refused: number };
  return access;
}

function seedLibrary() {
  bingers.follow(DUNE, {
    status: "to_watch",
    followed_at: "2026-10-03T10:00:00Z",
  });
  bingers.follow(BREAKING_BAD, {
    status: "completed",
    followed_at: "2026-01-01T10:00:00Z",
    last_watched_at: "2026-03-01T10:00:00Z",
    furthest: { season: 5, number: 16 },
    favorite: true,
  });
  bingers.follow(SEVERANCE, {
    status: "watch_next",
    followed_at: "2026-02-01T10:00:00Z",
    last_watched_at: "2026-11-20T21:00:00Z",
    furthest: { season: 2, number: 3 },
  });
  bingers.follow(INCEPTION, {
    status: "watched",
    followed_at: "2026-04-01T10:00:00Z",
    last_watched_at: "2026-04-02T21:00:00Z",
    favorite: true,
  });
  bingers.follow(THE_WIRE, {
    status: "not_started",
    followed_at: "2026-10-01T10:00:00Z",
  });
  bingers.follow(NEW_SHOW, {
    status: "upcoming",
    followed_at: "2026-09-01T10:00:00Z",
    last_watched_at: "2026-09-10T10:00:00Z",
    furthest: { season: 1, number: 8 },
  });
  bingers.follow(STOPPED, {
    status: "stopped",
    followed_at: "2025-01-01T10:00:00Z",
    last_watched_at: "2025-02-01T10:00:00Z",
    furthest: { season: 1, number: 2 },
  });
  bingers.follow(LATER, {
    status: "watch_later",
    followed_at: "2026-05-01T10:00:00Z",
  });
}

function imdbIds(snapshot: { entries: { imdbId?: string }[] }) {
  return snapshot.entries.map((entry) => entry.imdbId);
}

beforeEach(() => {
  bingers.reset();
  server.use(bingers.handler);
  useBingersApp();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Bingers Source lists", () => {
  it("need a Connection", async () => {
    expect(sourceRequiresConnection("bingers", "me/watchlist")).toBe(true);
    await expect(
      bingersProvider.fetchSource("me/watchlist", { connection: null }),
    ).rejects.toMatchObject({ reason: "needs_connection" });
    await expect(
      bingersProvider.validateSource("me/watchlist", { connection: null }),
    ).resolves.toEqual({ ok: false, reason: "needs_connection" });
  });

  it("name and describe each fixed Source list", () => {
    const refs = (CONNECTION_SOURCES.bingers ?? []).map((source) => source.ref);
    expect(refs).toContain("me/watchlist");
    expect(refs).toContain("me/charts/trending/movie");
    expect(sourceTitle("bingers", "me/watch-next")).toBe("Bingers Watch Next");
    expect(sourceTitle("bingers", "me/charts/popular/show")).toBe(
      "Bingers Popular Shows",
    );
    expect(describeSourceRef("bingers", "me/charts/trending/movie").url).toBe(
      "https://bingers.app/explore/movie-trending",
    );
    expect(listTypeOf("bingers", `me/lists/${bingersId(77)}`)).toBe(
      "bingers:me/lists/{id}",
    );
    expect(sourcePageUrl("bingers", `me/lists/${bingersId(77)}`, "leo")).toBe(
      `https://bingers.app/lists/leo/${bingersId(77)}`,
    );
    expect(sourceHasAddedDates("bingers", "me/watchlist")).toBe(true);
    expect(sourceHasAddedDates("bingers", "me/favorites")).toBe(false);
    expect(sourceHasAddedDates("bingers", "me/charts/trending/show")).toBe(
      false,
    );
  });

  it("split one library read into the status lists, oldest first", async () => {
    seedLibrary();
    const ctx = { connection: connection() };
    const read = (ref: string) =>
      bingersProvider.fetchSource(ref, ctx).then(imdbIds);

    expect(await read("me/watchlist")).toEqual([THE_WIRE.imdb, DUNE.imdb]);
    expect(await read("me/watch-next")).toEqual([SEVERANCE.imdb]);
    expect(await read("me/watching")).toEqual([NEW_SHOW.imdb, SEVERANCE.imdb]);
    expect(await read("me/upcoming")).toEqual([NEW_SHOW.imdb]);
    expect(await read("me/watch-later")).toEqual([LATER.imdb]);
    expect(await read("me/stopped")).toEqual([STOPPED.imdb]);
    expect(await read("me/completed")).toEqual([BREAKING_BAD.imdb]);
    expect(await read("me/watched")).toEqual([INCEPTION.imdb]);
    expect(await read("me/history")).toEqual([
      STOPPED.imdb,
      BREAKING_BAD.imdb,
      INCEPTION.imdb,
      NEW_SHOW.imdb,
      SEVERANCE.imdb,
    ]);
    expect(await read("me/library")).toHaveLength(8);

    expect(bingers.requestsOf("/library")).toHaveLength(1);
    expect(bingers.requestsOf("/titles")).toHaveLength(1);
  });

  it("dates entries and gives their type, name and year", async () => {
    seedLibrary();
    const snapshot = await bingersProvider.fetchSource("me/watch-next", {
      connection: connection(),
    });
    expect(snapshot).toEqual({
      complete: true,
      entries: [
        {
          type: "series",
          imdbId: SEVERANCE.imdb,
          externalIds: { tmdb: { id: 95396, type: "series" } },
          title: "Severance",
          year: 2022,
          addedAt: "2026-11-20T21:00:00Z",
        },
      ],
    });
  });

  it("reads every library page", async () => {
    for (let n = 0; n < 250; n++) {
      bingers.follow(
        {
          id: bingersId(1000 + n),
          kind: "movie",
          title: `Movie ${n}`,
          year: 2000,
          imdb: `tt${String(5_000_000 + n)}`,
        },
        { status: "to_watch", followed_at: "2026-01-01T00:00:00Z" },
      );
    }
    const snapshot = await bingersProvider.fetchSource("me/watchlist", {
      connection: connection(),
    });
    expect(snapshot.complete).toBe(true);
    expect(snapshot.entries).toHaveLength(250);
    expect(bingers.requestsOf("/library")).toHaveLength(3);
    const lookups = bingers.requestsOf("/titles");
    expect(lookups.map((r) => r.query.get("ids")?.split(",").length)).toEqual(
      expect.arrayContaining([expect.any(Number)]),
    );
    for (const lookup of lookups) {
      expect(lookup.query.get("ids")?.split(",").length).toBeLessThanOrEqual(
        100,
      );
    }
  });

  it("keeps a Title with no IMDb ID by its TMDB ID", async () => {
    bingers.follow(NO_IMDB, {
      status: "to_watch",
      followed_at: "2026-01-01T00:00:00Z",
    });
    const snapshot = await bingersProvider.fetchSource("me/watchlist", {
      connection: connection(),
    });
    expect(snapshot.entries).toEqual([
      expect.objectContaining({
        externalIds: { tmdb: { id: 424242, type: "movie" } },
      }),
    ]);
    expect(bingersProvider.resolutionKey?.(snapshot.entries[0])).toEqual({
      namespace: "bingers-movie",
      externalId: "424242",
    });
  });

  it("reads favorites in the user's order", async () => {
    seedLibrary();
    bingers.favorites = [INCEPTION.id, BREAKING_BAD.id];
    const snapshot = await bingersProvider.fetchSource("me/favorites", {
      connection: connection(),
    });
    expect(imdbIds(snapshot)).toEqual([INCEPTION.imdb, BREAKING_BAD.imdb]);
  });

  it("reads a custom list in its order, over pages", async () => {
    const id = bingersId(500);
    const items: string[] = [];
    for (let n = 0; n < 230; n++) {
      const title = bingers.addTitle({
        id: bingersId(2000 + n),
        kind: n % 2 ? "show" : "movie",
        title: `T${n}`,
        year: 2001,
        imdb: `tt${String(6_000_000 + n)}`,
      });
      items.push(title.id);
    }
    bingers.lists.set(id, { name: "Comfort shows", items });
    const ctx = { connection: connection() };

    await expect(
      bingersProvider.validateSource(`me/lists/${id.toUpperCase()}`, ctx),
    ).resolves.toEqual({
      ok: true,
      ref: `me/lists/${id}`,
      suggestedTitle: "Comfort shows",
      defaultDisplayMode: "split",
    });
    const snapshot = await bingersProvider.fetchSource(`me/lists/${id}`, ctx);
    expect(snapshot.complete).toBe(true);
    expect(snapshot.entries).toHaveLength(230);
    expect(snapshot.entries[0]).toMatchObject({
      imdbId: "tt6000000",
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(bingers.requestsOf("/titles")).toHaveLength(0);
  });

  it("offers the user's custom lists", async () => {
    bingers.lists.set(bingersId(600), { name: " Halloween ", items: [] });
    bingers.lists.set("not-a-uuid", { name: "Bad", items: [] });
    await expect(
      bingersProvider.listConnectionSources?.(connection()),
    ).resolves.toEqual([
      {
        ref: `me/lists/${bingersId(600)}`,
        kind: "list",
        label: "Halloween",
        defaultDisplayMode: "split",
      },
    ]);
  });

  it("reads charts through the Connection", async () => {
    bingers.addTitle(DUNE);
    bingers.addTitle(INCEPTION);
    bingers.charts.set("popular/movie", [INCEPTION.id, DUNE.id]);
    const snapshot = await bingersProvider.fetchSource(
      "me/charts/popular/movie",
      { connection: connection() },
    );
    expect(imdbIds(snapshot)).toEqual([INCEPTION.imdb, DUNE.imdb]);
    const [request] = bingers.requestsOf("/trending");
    expect(Object.fromEntries(request.query)).toEqual({
      kind: "movie",
      list: "popular",
      limit: "100",
    });
    expect(request.token).toBe("bingers-token");
    expect(bingersProvider.freshnessFor?.("me/charts/popular/movie")).toBe(
      6 * 60 * 60_000,
    );
  });

  it("names the reason of a refused read", async () => {
    const ctx = { connection: connection() };
    bingers.fail("/library", 403, {
      error: { code: "forbidden", message: "API access needs a plan" },
    });
    await expect(
      bingersProvider.fetchSource("me/watchlist", ctx),
    ).rejects.toMatchObject({ reason: "premium_only" });

    bingers.fail("/me", 403, {
      error: { code: "forbidden", message: "API access needs a plan" },
    });
    await expect(
      bingersProvider.validateSource("me/watchlist", ctx),
    ).rejects.toMatchObject({ reason: "premium_only" });

    bingers.fail("/favorites", 403, {
      error: { code: "insufficient_scope", message: "library:read" },
    });
    await expect(
      bingersProvider.fetchSource("me/favorites", ctx),
    ).rejects.toMatchObject({ reason: "needs_connection" });

    await expect(
      bingersProvider.fetchSource(`me/lists/${bingersId(404)}`, ctx),
    ).rejects.toMatchObject({ reason: "not_found" });

    const refused = { connection: connection() };
    bingers.fail("/trending", 401);
    await expect(
      bingersProvider.fetchSource("me/charts/trending/show", refused),
    ).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(refused.connection.refused).toBe(1);

    await expect(
      bingersProvider.fetchSource("me/nothing", ctx),
    ).rejects.toMatchObject({ reason: "not_found" });
  });
});

describe("Bingers Actions", () => {
  const actions = bingersProvider.actions;
  if (!actions) throw new Error("Bingers has Actions");

  it("gives the watchlist and the watched Titles", async () => {
    seedLibrary();
    const membership = await actions.getMembership(connection());
    expect(new Set(membership.watchlist)).toEqual(
      new Set([DUNE.imdb, THE_WIRE.imdb]),
    );
    expect(new Set(membership.watched)).toEqual(
      new Set([
        BREAKING_BAD.imdb,
        SEVERANCE.imdb,
        INCEPTION.imdb,
        NEW_SHOW.imdb,
        STOPPED.imdb,
      ]),
    );
    expect(membership.ratings).toEqual({});
  });

  it("follows a Title that is not in the library", async () => {
    bingers.addTitle(DUNE);
    await actions.perform(
      connection(),
      { kind: "watchlist", add: true },
      { imdbId: "tt15239678", type: "movie" },
    );
    expect(bingers.actions).toEqual([
      { actions: [{ action: "follow", title: "imdb:movie:tt15239678" }] },
    ]);
  });

  it("leaves a Title that the library has", async () => {
    seedLibrary();
    await actions.perform(
      connection(),
      { kind: "watchlist", add: true },
      { imdbId: THE_WIRE.imdb ?? "", type: "series" },
    );
    await actions.perform(
      connection(),
      { kind: "watchlist", add: true, preserveExistingStatus: true },
      { imdbId: STOPPED.imdb ?? "", type: "series" },
    );
    expect(bingers.actions).toEqual([]);
  });

  it("counts a show with nothing watched as on the watchlist, whatever its status", async () => {
    seedLibrary();
    bingers.follow(FRESH, {
      status: "watch_next",
      followed_at: "2026-11-01T10:00:00Z",
    });
    const ctx = connection();
    expect((await actions.getMembership(ctx)).watchlist).toContain(FRESH.imdb);
    expect(
      imdbIds(
        await bingersProvider.fetchSource("me/watchlist", { connection: ctx }),
      ),
    ).toContain(FRESH.imdb);

    const target = { imdbId: FRESH.imdb ?? "", type: "series" as const };
    await actions.perform(ctx, { kind: "watchlist", add: true }, target);
    expect(bingers.actions).toEqual([]);
    await actions.perform(ctx, { kind: "watchlist", add: false }, target);
    expect(bingers.actions).toEqual([
      { actions: [{ action: "unfollow", title: "imdb:show:tt99000004" }] },
    ]);
    await expect(
      actions.perform(
        ctx,
        { kind: "watchlist", add: true },
        { imdbId: SEVERANCE.imdb ?? "", type: "series" },
      ),
    ).rejects.toThrow(
      "Bingers did not add it to your watchlist, because you started this show.",
    );
  });

  it("refuses to move a started Title back to the watchlist", async () => {
    seedLibrary();
    await expect(
      actions.perform(
        connection(),
        { kind: "watchlist", add: true },
        { imdbId: STOPPED.imdb ?? "", type: "series" },
      ),
    ).rejects.toThrow(
      new ActionRefusedError(
        "bingers",
        "Bingers did not add it to your watchlist, because you stopped this show.",
      ),
    );
    expect(bingers.actions).toEqual([]);
  });

  it("unfollows only a Title that nothing was watched of", async () => {
    seedLibrary();
    const ctx = connection();
    await actions.perform(
      ctx,
      { kind: "watchlist", add: false },
      { imdbId: BREAKING_BAD.imdb ?? "", type: "series" },
    );
    expect(bingers.actions).toEqual([]);

    await actions.perform(
      ctx,
      { kind: "watchlist", add: false },
      { imdbId: THE_WIRE.imdb ?? "", type: "series" },
    );
    expect(bingers.actions).toEqual([
      { actions: [{ action: "unfollow", title: "imdb:show:tt0306414" }] },
    ]);
  });

  it("marks a movie and episodes watched, 100 a request", async () => {
    seedLibrary();
    const ctx = connection();
    await actions.perform(
      ctx,
      { kind: "watched", add: true, watchedAt: "2026-11-29T20:00:00.000Z" },
      { imdbId: DUNE.imdb ?? "", type: "movie" },
    );
    const episodes = Array.from({ length: 150 }, (_, index) => ({
      season: 1 + Math.floor(index / 50),
      episode: 1 + (index % 50),
    }));
    await actions.perform(
      ctx,
      { kind: "watched", add: true },
      { imdbId: SEVERANCE.imdb ?? "", type: "series", episodes },
    );
    expect(bingers.scrobbles[0]).toEqual({
      items: [
        {
          title: "imdb:movie:tt15239678",
          watched_at: "2026-11-29T20:00:00.000Z",
        },
      ],
    });
    expect(bingers.scrobbles).toHaveLength(3);
    expect(JSON.stringify(bingers.scrobbles[1])).toContain(
      JSON.stringify({ title: "imdb:show:tt11280740", season: 1, episode: 1 }),
    );
  });

  it("unwatches through library actions", async () => {
    seedLibrary();
    await actions.perform(
      connection(),
      { kind: "watched", add: false },
      {
        imdbId: SEVERANCE.imdb ?? "",
        type: "series",
        episode: { season: 2, episode: 3 },
      },
    );
    expect(bingers.actions).toEqual([
      {
        actions: [
          {
            action: "unwatch",
            title: "imdb:show:tt11280740",
            season: 2,
            episode: 3,
          },
        ],
      },
    ]);
  });

  it("says when Bingers does not know the Title", async () => {
    await expect(
      actions.perform(
        connection(),
        { kind: "watched", add: true },
        { imdbId: "tt0000001", type: "movie" },
      ),
    ).rejects.toBeInstanceOf(UnknownTitleError);
    await expect(
      actions.perform(
        connection(),
        { kind: "watchlist", add: true },
        { imdbId: "tt0000001", type: "movie" },
      ),
    ).rejects.toBeInstanceOf(UnknownTitleError);
  });

  it("reads the library again after a write", async () => {
    seedLibrary();
    const ctx = connection();
    await bingersProvider.fetchSource("me/watchlist", { connection: ctx });
    bingers.addTitle({ ...DUNE, id: bingersId(31), imdb: "tt0000031" });
    await actions.perform(
      ctx,
      { kind: "watchlist", add: true },
      { imdbId: "tt0000031", type: "movie" },
    );
    const after = await bingersProvider.fetchSource("me/watchlist", {
      connection: ctx,
    });
    expect(imdbIds(after)).toContain("tt0000031");
    expect(bingers.requestsOf("/library")).toHaveLength(2);
  });

  it("marks stale the Source lists that each Action changes", () => {
    expect(actions.affectedSources({ kind: "watchlist", add: false })).toEqual([
      "me/watchlist",
      "me/watch-next",
      "me/watching",
      "me/upcoming",
      "me/library",
    ]);
    expect(actions.affectedSources({ kind: "watched", add: true })).toContain(
      "me/history",
    );
    expect(actions.kinds).toEqual(["watchlist", "watched"]);
  });
});

describe("Bingers OAuth", () => {
  it("asks for the library scopes and binds the token to the REST API", () => {
    expect(bingersProvider.oauth).toMatchObject({
      authorizeUrl: "https://api.bingers.app/auth/oauth2/authorize",
      tokenUrl: "https://api.bingers.app/auth/oauth2/token",
      scopes: ["library:read", "library:write", "offline_access", "profile"],
      extraParams: { resource: "https://api.bingers.app/v1" },
    });
    expect(bingersProvider.oauth?.clientId()).toBe(
      "https://api.stremlist.test/oauth/bingers/client.json",
    );
  });

  it("reads the handle of the connected user", async () => {
    await expect(
      bingersProvider.oauth?.fetchUsername?.("bingers-token"),
    ).resolves.toBe("leo");
    bingers.handle = null;
    await expect(
      bingersProvider.oauth?.fetchUsername?.("bingers-token"),
    ).resolves.toBeNull();
    bingers.fail("/me", 403);
    await expect(
      bingersProvider.oauth?.fetchUsername?.("bingers-token"),
    ).resolves.toBeNull();
  });
});
