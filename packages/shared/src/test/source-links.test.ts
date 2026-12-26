import type { ParsedSourceLink } from "../providers";
import {
  describeSourceRef,
  listTypeOf,
  parseSourceLink,
  sourceRequiresConnection,
  PUBLIC_SOURCES,
  sourceTitle,
} from "../providers";
import { SIMKL_ADULT_GENRES, SIMKL_GENRES } from "../simkl-charts";
import { sourceHasAddedDates, sourceTitleType } from "../list-merge";
import { describe, expect, it } from "vite-plus/test";

const JUSTWATCH_ID = "tl-us-0f1e2d3c-4b5a-4968-8776-655443322110";

function parsed(
  provider: ParsedSourceLink["provider"],
  ref: string,
  kind: ParsedSourceLink["kind"],
  extra: Partial<ParsedSourceLink> = {},
) {
  return { provider, sourceRef: ref, kind, ...extra };
}

describe("parseSourceLink: IMDb", () => {
  it.each([
    ["ur12345678", "ur12345678"],
    ["  UR12345678  ", "ur12345678"],
    ["https://www.imdb.com/user/ur12345678/watchlist", "ur12345678"],
    [
      "https://www.imdb.com/user/ur12345678/watchlist/?ref_=nv_usr_wl_all_0",
      "ur12345678",
    ],
    ["imdb.com/user/ur12345678/watchlist", "ur12345678"],
    ["https://m.imdb.com/user/ur12345678/watchlist", "ur12345678"],
    ["https://www.imdb.com/user/ur12345678/", "ur12345678"],
  ])("reads the watchlist of %j", (input, ref) => {
    expect(parseSourceLink(input)).toEqual(parsed("imdb", ref, "watchlist"));
  });

  it.each([
    ["p.leo123", "p.leo123"],
    ["https://www.imdb.com/user/p.leo123/watchlist", "p.leo123"],
    ["https://www.imdb.com/user/p.leo123/watchlist?ref_=x", "p.leo123"],
  ])("keeps the p. handle of %j for the adapter to resolve", (input, ref) => {
    expect(parseSourceLink(input)).toEqual(parsed("imdb", ref, "watchlist"));
  });

  it.each([
    ["ls123456789", "ls123456789"],
    ["https://www.imdb.com/list/ls123456789/", "ls123456789"],
    ["https://www.imdb.com/list/LS123456789/?sort=list_order", "ls123456789"],
  ])("reads the list %j", (input, ref) => {
    expect(parseSourceLink(input)).toEqual(parsed("imdb", ref, "list"));
  });

  it.each([
    ["https://www.imdb.com/user/ur12345678/ratings", "ur12345678/ratings"],
    ["https://www.imdb.com/user/ur12345678/ratings/", "ur12345678/ratings"],
    [
      "https://www.imdb.com/user/ur12345678/ratings?sort=date_added%2Cdesc",
      "ur12345678/ratings",
    ],
    ["imdb.com/user/UR12345678/Ratings/", "ur12345678/ratings"],
    ["https://m.imdb.com/user/ur12345678/ratings", "ur12345678/ratings"],
    ["https://www.imdb.com/user/p.leo123/ratings", "p.leo123/ratings"],
  ])("reads the ratings of %j, not the watchlist", (input, ref) => {
    expect(parseSourceLink(input)).toEqual(parsed("imdb", ref, "list"));
  });

  it.each([
    "imdb:most-popular-movies",
    "imdb:top-rated-tv",
    "imdb:box-office",
    "imdb:top-rated-indian-movies",
    "imdb:lowest-rated-movies",
  ])("reads the built-in chart %j", (input) => {
    expect(parseSourceLink(input)).toEqual(parsed("imdb", input, "chart"));
  });

  it.each([
    "imdb:not-a-chart",
    "https://www.imdb.com/title/tt0111161/",
    "tt0111161",
    "https://example.com/user/ur12345678/watchlist",
    "https://www.imdb.com/chart/top/",
    "https://www.imdb.com/user/ur12/ratings",
    "https://www.imdb.com/user/ur12345678/ratings/extra",
    "ur12345678/ratings",
  ])("does not read %j", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });
});

describe("parseSourceLink: Trakt", () => {
  it("reads a user's watchlist, with the user name lowercased", () => {
    expect(parseSourceLink("https://trakt.tv/users/LeoM/watchlist")).toEqual(
      parsed("trakt", "users/leom/watchlist", "watchlist", {
        suggestedTitle: "LeoM's watchlist",
      }),
    );
  });

  it("reads an official list by its slug", () => {
    expect(
      parseSourceLink(
        "https://trakt.tv/lists/official/the-dark-knight-collection",
      ),
    ).toEqual(parsed("trakt", "lists/the-dark-knight-collection", "list"));
  });

  it.each([
    "https://trakt.tv/users/leo/lists/sci-fi-picks",
    "trakt.tv/users/leo/lists/sci-fi-picks?sort=rank,asc",
    "https://app.trakt.tv/users/LEO/lists/Sci-Fi-Picks",
  ])("reads the user list %j", (input) => {
    expect(parseSourceLink(input)).toEqual(
      parsed("trakt", "users/leo/lists/sci-fi-picks", "list"),
    );
  });

  it.each([
    ["https://trakt.tv/lists/2142753", "lists/2142753"],
    ["https://trakt.tv/lists/Star-Wars-Saga", "lists/star-wars-saga"],
  ])("reads the shared list %j", (input, ref) => {
    expect(parseSourceLink(input)).toEqual(parsed("trakt", ref, "list"));
  });

  it.each([
    "https://app.trakt.tv/lists/smart/view/silos",
    "app.trakt.tv/lists/smart/view/Silos?type=movies",
  ])("reads the smart list %j", (input) => {
    expect(parseSourceLink(input)).toEqual(
      parsed("trakt", "smart-lists/silos", "list"),
    );
    expect(sourceRequiresConnection("trakt", "smart-lists/silos")).toBe(false);
  });

  it.each([
    ["favorites", "list"],
    ["ratings", "list"],
    ["history", "history"],
    ["collection", "collection"],
  ] as const)("reads a user's %s", (source, kind) => {
    expect(parseSourceLink(`https://trakt.tv/users/LeoM/${source}`)).toEqual(
      parsed("trakt", `users/leom/${source}`, kind, {
        suggestedTitle: `LeoM's ${source}`,
      }),
    );
    expect(sourceRequiresConnection("trakt", `users/leom/${source}`)).toBe(
      false,
    );
    expect(parseSourceLink(`https://trakt.tv/users/me/${source}`)).toEqual(
      parsed("trakt", `me/${source}`, kind),
    );
    expect(sourceRequiresConnection("trakt", `me/${source}`)).toBe(true);
  });

  it.each([
    ["https://trakt.tv/movies/boxoffice", "boxoffice"],
    ["https://trakt.tv/movies/watched", "watched"],
    ["https://trakt.tv/shows/watched/weekly", "watched"],
    ["https://trakt.tv/movies/collected/weekly", "collected"],
    ["https://trakt.tv/movies/played/weekly", "played"],
    ["https://trakt.tv/shows/favorited/weekly", "favorited"],
    ["https://trakt.tv/movies/recommended/weekly", "recommended"],
  ])("reads the chart %j", (input, ref) => {
    expect(parseSourceLink(input)).toEqual(parsed("trakt", ref, "chart"));
  });

  it.each([
    "https://trakt.tv/users/leo",
    "https://trakt.tv/movies/inception-2010",
    "https://trakt.tv/movies/watched/monthly",
    "https://trakt.tv/movies/trending/weekly",
    "https://trakt.tv/users/leo/ratings/movies/10",
    "https://trakt.tv/users/leo/constructor",
    "https://app.trakt.tv/lists/smart/view",
    "https://app.trakt.tv/lists/smart",
  ])("does not read %j", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });
});

describe("parseSourceLink: MDBList", () => {
  it("reads a list, which always needs a Connection", () => {
    expect(
      parseSourceLink("https://mdblist.com/lists/LeoM/Top-Movies-2026"),
    ).toEqual(parsed("mdblist", "lists/LeoM/Top-Movies-2026", "list"));
    expect(
      sourceRequiresConnection("mdblist", "lists/LeoM/Top-Movies-2026"),
    ).toBe(true);
  });

  it("reads a watchlist", () => {
    expect(parseSourceLink("mdblist.com/watchlist/leo")).toEqual(
      parsed("mdblist", "watchlist/leo", "watchlist", {
        suggestedTitle: "MDBList watchlist",
      }),
    );
  });

  it.each([
    "https://mdblist.com/lists/leom",
    "https://mdblist.com/lists/official/movies/justwatch-streaming-charts",
    "https://mdblist.com/movie/2xwba-the-love-hypothesis",
  ])("does not read %j", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });
});

describe("parseSourceLink: JustWatch", () => {
  it.each([
    `https://www.justwatch.com/us/lists/my-lists?id=${JUSTWATCH_ID}`,
    `https://www.justwatch.com/shared?id=${JUSTWATCH_ID}`,
    `https://www.justwatch.com/fr/lists/${JUSTWATCH_ID}`,
    `https://www.justwatch.com/fr/lists/my-lists?inner_tab=custom_lists&list_id=${JUSTWATCH_ID}`,
    `justwatch.com/shared?id=${JUSTWATCH_ID.toUpperCase()}`,
    JUSTWATCH_ID,
    JUSTWATCH_ID.toUpperCase(),
  ])("reads the list in %j", (input) => {
    expect(parseSourceLink(input)).toEqual(
      parsed("justwatch", JUSTWATCH_ID, "list"),
    );
  });

  it("reads a public list", () => {
    const id = JUSTWATCH_ID.replace("tl-us-", "tl-pa-");
    expect(
      parseSourceLink(
        `https://www.justwatch.com/us/lists/public-lists?list_id=${id}`,
      ),
    ).toEqual(parsed("justwatch", id, "list"));
  });

  it.each([
    "https://www.justwatch.com/us/watchlist",
    "https://www.justwatch.com/us/movie/inception",
    "https://example.com/shared?id=" + JUSTWATCH_ID,
    "tl-us-not-a-uuid",
  ])("does not read %j", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });
});

describe("parseSourceLink: SensCritique", () => {
  it.each([
    "https://www.senscritique.com/Leo_M",
    "https://www.senscritique.com/Leo_M/collection?action=WISH",
    "senscritique.com/Leo_M/collection",
    "senscritique.com/Leo_M/listes",
  ])("reads the wishlist of the profile in %j", (input) => {
    expect(parseSourceLink(input)).toEqual(
      parsed("senscritique", "users/Leo_M/wishes", "watchlist", {
        suggestedTitle: "Leo_M's wishlist",
      }),
    );
  });

  it.each([
    ["DONE&universe=1", "done", "history", "watched"],
    ["done", "done", "history", "watched"],
    [
      "RATING&universe=4&order=POPULARITY_DESC&page=2",
      "rated",
      "list",
      "ratings",
    ],
    ["recommend", "recommend", "list", "favorites"],
    ["Wish&universe=4", "wishes", "watchlist", "wishlist"],
    ["CURRENT&universe=4", "current", "status", "in progress"],
    ["RECENT", "liked", "list", "likes"],
  ] as const)(
    "reads the collection of action=%s",
    (query, collection, kind, noun) => {
      expect(
        parseSourceLink(
          `https://www.senscritique.com/LeoM/collection?action=${query}`,
        ),
      ).toEqual(
        parsed("senscritique", `users/LeoM/${collection}`, kind, {
          suggestedTitle: `LeoM's ${noun}`,
        }),
      );
    },
  );

  it.each([
    "DONE&yearDateDone=2024",
    "done&universe=1&yearDateDone=2024&order=POPULARITY_DESC",
  ])("reads the watched collection of one year from action=%s", (query) => {
    expect(
      parseSourceLink(
        `https://www.senscritique.com/LeoM/collection?action=${query}`,
      ),
    ).toEqual(
      parsed("senscritique", "users/LeoM/done/2024", "history", {
        suggestedTitle: "LeoM's watched in 2024",
      }),
    );
  });

  it.each([
    "https://www.senscritique.com/liste/films_cultes/3171742",
    "https://www.senscritique.com/liste/top_10_films/3171742",
    "https://www.senscritique.com/top/les_meilleurs_films_de_2019/3171742",
    "https://www.senscritique.com/top/2019/3171742",
  ])("reads the list %s by its ID", (link) => {
    expect(parseSourceLink(link)).toEqual(
      parsed("senscritique", "lists/3171742", "list"),
    );
  });

  it("reads the results of a poll by their ID", () => {
    expect(
      parseSourceLink(
        "https://www.senscritique.com/top/resultats/Les_meilleurs_films_de_2025/3996052",
      ),
    ).toEqual(parsed("senscritique", "polls/3996052", "chart"));
  });

  it.each([
    ["films/tops/top111", "top111-movies"],
    ["series/tops/top111", "top111-series"],
    ["films/tops/top100-des-top10", "top100-movies"],
    ["series/tops/top100-des-top10", "top100-series"],
    ["series/tops/top111anime", "top111-anime"],
  ])("reads the chart %s", (path, ref) => {
    expect(parseSourceLink(`https://www.senscritique.com/${path}`)).toEqual(
      parsed("senscritique", ref, "chart"),
    );
  });

  it.each([
    "https://www.senscritique.com/",
    "https://www.senscritique.com/film/inception/450170",
    "https://www.senscritique.com/serie/breaking_bad/507411",
    "https://www.senscritique.com/liste/films_cultes",
    "https://www.senscritique.com/films",
    "https://www.senscritique.com/films/tops/top42",
    "https://www.senscritique.com/films/sondages",
    "https://www.senscritique.com/top/resultats/no-id",
    "https://www.senscritique.com/top/no-id",
    "https://www.senscritique.com/films/tops/top111anime",
    "https://www.senscritique.com/LeoM/collection?action=SHOPPING_LIST",
    "https://www.senscritique.com/LeoM/collection?action=DONE&universe=2",
    "https://www.senscritique.com/LeoM/collection?action=DONE&genreId=12",
    "https://www.senscritique.com/LeoM/collection?yearDateDone=2024",
    "https://www.senscritique.com/LeoM/collection?action=RATING&yearDateDone=2024",
    "https://www.senscritique.com/LeoM/collection?action=DONE&yearDateDone=24",
  ])("does not read %j", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });
});

describe("parseSourceLink: Letterboxd", () => {
  it("reads a watchlist", () => {
    expect(parseSourceLink("https://letterboxd.com/LeoM/watchlist/")).toEqual({
      ...parsed("letterboxd", "users/leom/watchlist", "watchlist"),
      suggestedTitle: "leom's watchlist",
    });
  });

  it("reads a list", () => {
    expect(
      parseSourceLink("https://letterboxd.com/leom/list/Best-Of-2026/"),
    ).toEqual(parsed("letterboxd", "users/leom/lists/best-of-2026", "list"));
  });

  it("reads a share link, keeping the token case for the backend to encrypt", () => {
    expect(
      parseSourceLink(
        "https://letterboxd.com/leom/list/best-of-2026/share/2OS5xaC1fJOBBvGv/",
      ),
    ).toEqual(
      parsed(
        "letterboxd",
        "lbxshare/leom/list/best-of-2026/share/2OS5xaC1fJOBBvGv",
        "list",
      ),
    );
  });

  it.each([
    ["https://boxd.it/YtpP8", "lbxshort/YtpP8"],
    [
      "https://boxd.it/YtpP8$2OS5xaC1fJOBBvGv",
      "lbxshort/YtpP8$2OS5xaC1fJOBBvGv",
    ],
  ])(
    "carries a boxd.it short link for the backend to follow: %s",
    (input, ref) => {
      expect(parseSourceLink(input)).toEqual(parsed("letterboxd", ref, "list"));
    },
  );

  it.each([
    ["https://letterboxd.com/leom/films/", "users/leom/films", "leom's films"],
    [
      "https://letterboxd.com/leom/films/rated/4.0-5.0/",
      "users/leom/films/rated/4-5",
      "leom's films rated 4-5",
    ],
    [
      "https://letterboxd.com/leom/films/rated/4.5-5.0/",
      "users/leom/films/rated/4.5-5",
      "leom's films rated 4.5-5",
    ],
    [
      "https://letterboxd.com/leom/likes/films/",
      "users/leom/likes/films",
      "leom's liked films",
    ],
  ])("reads the member collection %s", (input, ref, title) => {
    expect(parseSourceLink(input)).toEqual({
      ...parsed("letterboxd", ref, "list"),
      suggestedTitle: title,
    });
  });

  it.each([
    "https://letterboxd.com/leom/diary/",
    "https://letterboxd.com/leom/films/diary/",
  ])("reads the diary as a history source: %s", (input) => {
    expect(parseSourceLink(input)).toEqual({
      ...parsed("letterboxd", "users/leom/diary", "history"),
      suggestedTitle: "leom's diary",
    });
  });

  it.each([
    "https://boxd.it/",
    "https://boxd.it/a/b",
    "https://letterboxd.com/film/harakiri/",
    "https://letterboxd.com/leom/films/rated/bogus/",
    "https://letterboxd.com/leom%2Fevil/watchlist/",
    "https://letterboxd.com/leom/watchlist/extra/",
    "https://letterboxd.com/leom/list/best/share//",
  ])("rejects unsupported routes without a request: %s", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });

  it.each([
    "share/v1:Zm9vYmFy",
    "lbxshare/leom/list/best-of-2026/share/2OS5xaC1fJOBBvGv",
    "lbxshort/YtpP8$2OS5xaC1fJOBBvGv",
  ])("never reveals a share token in the description: %s", (ref) => {
    const described = describeSourceRef("letterboxd", ref);
    expect(described).toEqual({
      kind: "list",
      detail: "Shared list",
      url: null,
    });
  });
});

describe("parseSourceLink: junk", () => {
  it.each([
    "",
    "   ",
    "hello",
    "not a link",
    "https://",
    "https://example.com/list/ls123456789",
    "https://netflix.com/browse/my-list",
    "javascript:alert(1)",
    "https://trakt.tv/users/alice%/watchlist",
    "https://mdblist.com/lists/alice/%E0%A4%A",
    "https://www.senscritique.com/liste/%/123",
  ])("returns null for %j", (input) => {
    expect(parseSourceLink(input)).toBeNull();
  });
});

describe("sourceRequiresConnection", () => {
  it.each([
    ["trakt", "me/watchlist", true],
    ["trakt", "users/leo/watchlist", false],
    ["trakt", "trending", false],
    ["simkl", "me/plantowatch", true],
    ["simkl", "me/ratings", true],
    ["simkl", "trending/movies", false],
    ["mdblist", "lists/leo/top", true],
    ["imdb", "ur12345678", false],
    ["justwatch", JUSTWATCH_ID, false],
  ] as const)("%s %s → %s", (provider, ref, expected) => {
    expect(sourceRequiresConnection(provider, ref)).toBe(expected);
  });
});

describe("describeSourceRef kind", () => {
  it.each([
    "https://www.imdb.com/user/ur12345678/watchlist",
    "https://www.imdb.com/list/ls012345678/",
    "https://www.imdb.com/user/ur12345678/ratings",
    "p.leom",
    "imdb:top-rated-movies",
    "https://trakt.tv/users/LeoM/watchlist",
    "https://trakt.tv/users/me/watchlist",
    "https://trakt.tv/users/LeoM/lists/horror",
    "https://trakt.tv/lists/official/star-wars",
    "https://trakt.tv/movies/trending",
    "https://app.trakt.tv/lists/smart/view/silos",
    "https://mdblist.com/lists/LeoM/top-movies",
    "https://mdblist.com/watchlist/LeoM",
    `https://www.justwatch.com/us/lists/${JUSTWATCH_ID}`,
    "https://www.senscritique.com/Sergent_Pepper/collection?action=WISH",
    "https://www.senscritique.com/Sergent_Pepper/collection?action=DONE",
    "https://www.senscritique.com/Sergent_Pepper/collection?action=RATING",
    "https://www.senscritique.com/Sergent_Pepper/collection?action=RECOMMEND",
    "https://www.senscritique.com/Sergent_Pepper/collection?action=CURRENT",
    "https://www.senscritique.com/Sergent_Pepper/collection?action=RECENT",
    "https://www.senscritique.com/Sergent_Pepper/collection?action=DONE&yearDateDone=2024",
    "https://www.senscritique.com/liste/films/369869",
    "https://www.senscritique.com/top/films_2019/2336121",
    "https://www.senscritique.com/films/tops/top111",
    "https://www.senscritique.com/series/tops/top111anime",
    "https://www.senscritique.com/top/resultats/films_2025/3996052",
    "https://letterboxd.com/leom/watchlist/",
    "https://letterboxd.com/leom/list/best-of-2026/",
    "https://letterboxd.com/leom/films/",
    "https://letterboxd.com/leom/films/rated/4.0-5.0/",
    "https://letterboxd.com/leom/likes/films/",
    "https://letterboxd.com/leom/diary/",
  ])("gives the kind that the link parser found for %s", (link) => {
    const parsed = parseSourceLink(link);
    expect(parsed).not.toBeNull();
    if (!parsed) return;
    expect(describeSourceRef(parsed.provider, parsed.sourceRef).kind).toBe(
      parsed.kind,
    );
  });

  it("knows the Source lists of the source tables", () => {
    expect(describeSourceRef("simkl", "me/completed").kind).toBe("status");
    expect(describeSourceRef("trakt", "me/up-next").kind).toBe("up_next");
  });

  it("names the Trakt calendars and Continue Watching", () => {
    expect(sourceTitle("trakt", "me/continue-watching")).toBe(
      "Trakt Continue Watching",
    );
    expect(sourceTitle("trakt", "me/calendar")).toBe("Trakt Calendar");
    expect(sourceRequiresConnection("trakt", "me/calendar")).toBe(true);
    expect(sourceTitle("trakt", "calendars/shows/premieres")).toBe(
      "Trakt Season Premieres",
    );
    expect(sourceRequiresConnection("trakt", "calendars/dvd")).toBe(false);
    expect(sourceTitleType("trakt", "calendars/shows/new")).toBe("series");
    expect(sourceTitleType("trakt", "calendars/movies")).toBe("movie");
    expect(sourceTitleType("trakt", "me/calendar")).toBeNull();
  });
});

describe("describeSourceRef", () => {
  it("describes a SensCritique wishlist as a watchlist", () => {
    expect(describeSourceRef("senscritique", "users/leom/wishes")).toEqual({
      kind: "watchlist",
      detail: "leom",
      url: "https://www.senscritique.com/leom/collection?action=WISH",
      title: "leom's wishlist",
    });
  });

  it("names a SensCritique collection after the user", () => {
    expect(describeSourceRef("senscritique", "users/leom/done")).toEqual({
      kind: "history",
      detail: "leom",
      url: "https://www.senscritique.com/leom/collection?action=DONE",
      title: "leom's watched",
    });
    expect(describeSourceRef("senscritique", "users/leom/rated")).toEqual({
      kind: "list",
      detail: "leom",
      url: "https://www.senscritique.com/leom/collection?action=RATING",
      title: "leom's ratings",
    });
    expect(
      describeSourceRef("senscritique", "users/leom/recommend"),
    ).toMatchObject({ kind: "list", title: "leom's favorites" });
    expect(describeSourceRef("senscritique", "users/leom/current")).toEqual({
      kind: "status",
      detail: "leom",
      url: "https://www.senscritique.com/leom/collection?action=CURRENT",
      title: "leom's in progress",
    });
    expect(describeSourceRef("senscritique", "users/leom/liked")).toEqual({
      kind: "list",
      detail: "leom",
      url: "https://www.senscritique.com/leom/collection?action=RECENT",
      title: "leom's likes",
    });
    expect(describeSourceRef("senscritique", "users/leom/done/2024")).toEqual({
      kind: "history",
      detail: "leom 2024",
      url: "https://www.senscritique.com/leom/collection?action=DONE&yearDateDone=2024",
      title: "leom's watched in 2024",
    });
  });

  it("names a SensCritique chart and poll", () => {
    expect(describeSourceRef("senscritique", "top111-series")).toEqual({
      kind: "chart",
      detail: null,
      url: "https://www.senscritique.com/series/tops/top111",
      title: "SensCritique Top 111 TV Shows",
    });
    expect(describeSourceRef("senscritique", "polls/3996052")).toEqual({
      kind: "chart",
      detail: "3996052",
      url: null,
    });
  });

  it("names a fixed Source list after its Provider and label", () => {
    expect(describeSourceRef("trakt", "trending")).toEqual({
      kind: "chart",
      detail: null,
      url: "https://trakt.tv/movies/trending",
      title: "Trakt Trending",
    });
    expect(describeSourceRef("simkl", "me/plantowatch")).toEqual({
      kind: "watchlist",
      detail: "Your account",
      url: null,
      title: "Simkl Plan to watch",
    });
  });

  it("describes a Letterboxd diary and films references", () => {
    expect(describeSourceRef("letterboxd", "users/leom/diary")).toEqual({
      kind: "history",
      detail: "leom",
      url: "https://letterboxd.com/leom/diary/",
      title: "leom's diary",
    });
    expect(
      describeSourceRef("letterboxd", "users/leom/films/rated/4.0-5.0"),
    ).toEqual({
      kind: "list",
      detail: "leom 4.0-5.0",
      url: "https://letterboxd.com/leom/films/rated/4.0-5.0/",
      title: "leom's films rated 4.0-5.0",
    });
  });

  it("names an IMDb chart after the chart", () => {
    expect(describeSourceRef("imdb", "imdb:top-rated-movies")).toMatchObject({
      kind: "chart",
      title: "Top 250 Movies",
    });
  });

  it("names a Trakt user's Source lists after the user", () => {
    expect(describeSourceRef("trakt", "users/sean/ratings")).toEqual({
      kind: "list",
      detail: "sean",
      url: "https://trakt.tv/users/sean/ratings",
      title: "sean's ratings",
    });
    expect(describeSourceRef("trakt", "users/sean/history")).toMatchObject({
      kind: "history",
      title: "sean's history",
    });
    expect(describeSourceRef("trakt", "me/favorites")).toEqual({
      kind: "list",
      detail: "Your account",
      url: null,
      title: "Trakt Favorites",
    });
    expect(describeSourceRef("trakt", "boxoffice")).toEqual({
      kind: "chart",
      detail: null,
      url: "https://trakt.tv/movies/boxoffice",
      title: "Trakt Box Office",
    });
  });

  it("names IMDb ratings and links them to their page", () => {
    expect(describeSourceRef("imdb", "ur12345678/ratings")).toEqual({
      kind: "list",
      detail: "ur12345678",
      url: "https://www.imdb.com/user/ur12345678/ratings",
      title: "IMDb Ratings",
    });
  });

  it("links a Trakt smart list to its page", () => {
    expect(describeSourceRef("trakt", "smart-lists/silos")).toEqual({
      kind: "list",
      detail: "silos",
      url: "https://app.trakt.tv/lists/smart/view/silos",
    });
    expect(describeSourceRef("trakt", "me/smart-lists/silos")).toEqual({
      kind: "list",
      detail: "Your account",
      url: "https://app.trakt.tv/lists/smart/view/silos",
    });
  });

  it("names the MDBList ratings, history and official charts", () => {
    expect(describeSourceRef("mdblist", "me/ratings")).toEqual({
      kind: "list",
      detail: "Your account",
      url: null,
      title: "MDBList Ratings",
    });
    expect(describeSourceRef("mdblist", "me/history")).toMatchObject({
      kind: "history",
      title: "MDBList History",
    });
    expect(describeSourceRef("mdblist", "official/trending")).toEqual({
      kind: "chart",
      detail: "Your account",
      url: null,
      title: "MDBList Trending",
    });
    expect(describeSourceRef("mdblist", "official/moviemeter")).toMatchObject({
      kind: "chart",
      title: "MDBList IMDb MovieMeter",
    });
    expect(describeSourceRef("mdblist", "official/top-new-chart")).toEqual({
      kind: "chart",
      detail: "top-new-chart",
      url: null,
    });
  });

  it("names the MDBList Up Next, collection and recommendations", () => {
    expect(describeSourceRef("mdblist", "me/up-next")).toMatchObject({
      kind: "up_next",
      title: "MDBList Up Next",
    });
    expect(describeSourceRef("mdblist", "me/collection")).toMatchObject({
      kind: "collection",
      title: "MDBList Collection",
    });
    expect(describeSourceRef("mdblist", "recommended/rising")).toMatchObject({
      kind: "chart",
      title: "MDBList Rising Fast",
    });
    expect(describeSourceRef("mdblist", "recommended/because-watched")).toEqual(
      {
        kind: "recommendations",
        detail: "because-watched",
        url: null,
      },
    );
    expect(listTypeOf("mdblist", "recommended/because-watched")).toBe(
      "mdblist:recommended/{section}",
    );
    expect(sourceTitleType("mdblist", "me/up-next")).toBe("series");
  });

  it("keeps an unknown reference as a list", () => {
    expect(describeSourceRef("trakt", "me/lists/42")).toEqual({
      kind: "list",
      detail: "me/lists/42",
      url: null,
    });
  });
});

describe("sourceHasAddedDates: IMDb", () => {
  it("dates watchlists, lists and ratings, not charts", () => {
    for (const ref of ["ur12345678", "ls012345678", "ur12345678/ratings"])
      expect(sourceHasAddedDates("imdb", ref)).toBe(true);
    for (const ref of ["imdb:top-rated-movies", "imdb:lowest-rated-movies"])
      expect(sourceHasAddedDates("imdb", ref)).toBe(false);
  });
});

describe("sourceHasAddedDates: Letterboxd", () => {
  it("has dates only for the diary", () => {
    expect(sourceHasAddedDates("letterboxd", "users/leom/diary")).toBe(true);
    for (const ref of [
      "users/leom/films",
      "users/leom/films/rated/4.0-5.0",
      "users/leom/likes/films",
      "users/leom/watchlist",
    ])
      expect(sourceHasAddedDates("letterboxd", ref)).toBe(false);
  });
});

describe("sourceHasAddedDates: Trakt", () => {
  it("dates favorites, ratings, history, collections and paused titles, not charts or calendars", () => {
    for (const ref of [
      "me/continue-watching",
      "me/favorites",
      "me/ratings",
      "users/sean/favorites",
      "users/sean/ratings",
      "users/sean/history",
      "users/sean/collection",
      "me/history",
      "me/collection",
    ])
      expect(sourceHasAddedDates("trakt", ref)).toBe(true);
    for (const ref of [
      "boxoffice",
      "watched",
      "smart-lists/silos",
      "me/calendar",
      "calendars/movies",
    ])
      expect(sourceHasAddedDates("trakt", ref)).toBe(false);
  });
});

describe("sourceHasAddedDates: SensCritique", () => {
  it("has no dates: collections carry no date for each entry", () => {
    for (const ref of [
      "users/leom/wishes",
      "users/leom/done",
      "users/leom/rated",
      "users/leom/recommend",
      "users/leom/current",
      "users/leom/liked",
      "users/leom/done/2024",
      "lists/369869",
      "top111-movies",
      "top111-anime",
      "polls/3996052",
    ])
      expect(sourceHasAddedDates("senscritique", ref)).toBe(false);
  });
});

describe("Simkl Source lists", () => {
  it("dates ratings by when they were given, but not the trending charts", () => {
    expect(sourceHasAddedDates("simkl", "me/ratings")).toBe(true);
    for (const ref of ["trending/movies", "trending/tv", "trending/anime"])
      expect(sourceHasAddedDates("simkl", ref)).toBe(false);
  });

  it("names the trending charts after Simkl and links its Most Watched pages", () => {
    expect(describeSourceRef("simkl", "trending/movies")).toEqual({
      kind: "chart",
      detail: null,
      url: "https://simkl.com/movies/best-movies/most-watched/",
      title: "Simkl Trending Movies",
    });
    expect(sourceTitle("simkl", "trending/tv")).toBe("Simkl Trending TV");
    expect(sourceTitle("simkl", "trending/anime")).toBe("Simkl Trending Anime");
    expect(describeSourceRef("simkl", "me/ratings")).toEqual({
      kind: "list",
      detail: "Your account",
      url: null,
      title: "Simkl Ratings",
    });
  });

  it("types the movie and TV charts, but not anime, which has films", () => {
    expect(sourceTitleType("simkl", "trending/movies")).toBe("movie");
    expect(sourceTitleType("simkl", "trending/tv")).toBe("series");
    expect(sourceTitleType("simkl", "trending/anime")).toBeNull();
    expect(sourceTitleType("simkl", "trending/movies/today")).toBe("movie");
    expect(sourceTitleType("simkl", "trending/tv/genre/drama")).toBe("series");
    expect(sourceTitleType("simkl", "trending/anime/genre/isekai")).toBeNull();
    expect(sourceTitleType("simkl", "dvd/releases")).toBe("movie");
  });

  it("names every trending chart after Simkl, with its period or genre", () => {
    expect(sourceTitle("simkl", "trending/movies/today")).toBe(
      "Simkl Trending Movies Today",
    );
    expect(sourceTitle("simkl", "trending/anime/month")).toBe(
      "Simkl Trending Anime This Month",
    );
    expect(
      describeSourceRef("simkl", "trending/tv/genre/korean-drama"),
    ).toEqual({
      kind: "chart",
      detail: null,
      url: "https://simkl.com/tv/best-shows/most-watched/",
      title: "Simkl Trending Korean Drama TV",
    });
    expect(sourceTitle("simkl", "trending/movies/genre/space-opera")).toBe(
      "Simkl Trending Space Opera Movies",
    );
    expect(sourceTitle("simkl", "dvd/releases")).toBe("Simkl DVD Releases");
    for (const ref of PUBLIC_SOURCES.simkl ?? [])
      expect(sourceTitle("simkl", ref.ref)).toMatch(/^Simkl /);
  });

  it("offers no adult genre", () => {
    for (const genres of Object.values(SIMKL_GENRES))
      for (const [slug] of genres)
        expect(SIMKL_ADULT_GENRES.has(slug)).toBe(false);
  });

  it("offers the week's charts and DVD releases as buttons, the other periods in a menu", () => {
    const buttons = (PUBLIC_SOURCES.simkl ?? []).filter(
      (source) => !source.menu,
    );
    expect(buttons.map((source) => source.ref)).toEqual([
      "trending/movies",
      "trending/tv",
      "trending/anime",
      "dvd/releases",
    ]);
  });

  it("dates Continue Watching by the pause, not Airing Soon or the charts", () => {
    expect(sourceHasAddedDates("simkl", "me/continue-watching")).toBe(true);
    expect(sourceHasAddedDates("simkl", "me/airing-soon")).toBe(false);
    expect(sourceHasAddedDates("simkl", "dvd/releases")).toBe(false);
    expect(sourceHasAddedDates("simkl", "trending/tv/genre/drama")).toBe(false);
    expect(sourceRequiresConnection("simkl", "me/airing-soon")).toBe(true);
    expect(sourceRequiresConnection("simkl", "trending/tv/genre/drama")).toBe(
      false,
    );
  });
});

describe("sourceHasAddedDates: MDBList", () => {
  it("dates the watchlist, ratings, history and collection, not lists or charts", () => {
    for (const ref of [
      "me/watchlist",
      "me/ratings",
      "me/history",
      "me/collection",
    ])
      expect(sourceHasAddedDates("mdblist", ref)).toBe(true);
    for (const ref of [
      "lists/14",
      "me/lists/42",
      "official/trending",
      "me/up-next",
      "recommended/rising",
    ])
      expect(sourceHasAddedDates("mdblist", ref)).toBe(false);
  });
});
