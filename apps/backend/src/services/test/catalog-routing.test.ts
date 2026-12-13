import { DEFAULT_NEW_TITLES_SETTINGS } from "@stremlist/shared/manifest-catalogs";
import type {
  ConfigList,
  NewTitlesSettings,
} from "@stremlist/shared/stremio.types";
import { describe, expect, it } from "vite-plus/test";
import { buildCatalogId, parseCatalogId } from "../catalog-id";
import { buildManifestCatalogs } from "../stremio-catalogs";

const FIRST = "77e10eda-0e07-4c60-8ec7-23fb1b1d0573";
const SECOND = "3be4e39f-3e27-42e7-a69f-c14f0709de52";

function list(overrides: Partial<ConfigList> = {}) {
  const value: ConfigList = {
    id: FIRST,
    provider: "imdb",
    sourceRef: "ur12345678",
    catalogTitle: "Leo Picks",
    sortOption: "added_at-asc",
    displayMode: "split",
    position: 0,
    ...overrides,
  };
  return value;
}

const second = (overrides: Partial<ConfigList> = {}) =>
  list({ id: SECOND, sourceRef: "ur87654321", position: 1, ...overrides });

function catalogsWithoutExtra(lists: ConfigList[]) {
  return buildManifestCatalogs(lists).map(({ id, name, type }) => ({
    id,
    name,
    type,
  }));
}

function both(listId: string, name: string) {
  return (["movie", "series"] as const).map((type) => ({
    id: `wl-${listId}-${type}`,
    name,
    type,
  }));
}

describe("catalog id helpers", () => {
  it("builds and parses movie ids", () => {
    const catalogId = buildCatalogId(FIRST, "movie");

    expect(catalogId).toBe(`wl-${FIRST}-movie`);
    expect(parseCatalogId(catalogId)).toEqual({
      kind: "list",
      listId: FIRST,
      type: "movie",
    });
  });

  it("rejects malformed ids", () => {
    expect(parseCatalogId("stremlist-movies")).toBeNull();
    expect(parseCatalogId("wl-not-a-uuid-series")).toBeNull();
    expect(parseCatalogId(`wl-${FIRST}-anime`)).toBeNull();
  });
});

describe("manifest catalog generation", () => {
  it("creates movie and series catalogs for each List title", () => {
    const lists = [
      list({ availableGenres: ["Comedy"] }),
      second({
        catalogTitle: "Family Queue",
        availableGenres: ["Comedy"],
        sortOption: "title-asc",
      }),
    ];
    const catalogs = buildManifestCatalogs(lists);

    for (const catalog of catalogs) {
      expect(catalog.extra?.[0]?.name).toBe("skip");
      const genre = catalog.extra?.find((extra) => extra.name === "genre");
      expect(genre?.isRequired).toBe(false);
      expect(genre?.optionsLimit).toBe(1);
      expect(genre?.options).toEqual(
        expect.arrayContaining([
          "1990s",
          "Shuffle",
          "Shortest",
          "IMDb Rating (Highest)",
        ]),
      );
    }
    expect(catalogsWithoutExtra(lists)).toEqual([
      ...both(FIRST, "Stremlist Leo Picks"),
      ...both(SECOND, "Stremlist Family Queue"),
    ]);
  });

  it("exposes enabled presets on the home and keeps search on the base catalog", () => {
    const catalogs = buildManifestCatalogs([
      list({
        catalogTitle: "Picks",
        sortOption: "title-asc",
        displayMode: "movie",
        catalogSettings: { presets: ["short", "rated", "shuffle"] },
      }),
    ]);
    const hasSearch = (catalog: (typeof catalogs)[number]) =>
      catalog.extra?.some((extra) => extra.name === "search");
    expect(catalogs.map((catalog) => catalog.id)).toEqual([
      `wl-${FIRST}-movie`,
      `wl-${FIRST}-movie--short`,
      `wl-${FIRST}-movie--rated`,
      `wl-${FIRST}-movie--shuffle`,
    ]);
    expect(hasSearch(catalogs[0])).toBe(true);
    expect(catalogs.slice(1).some(hasSearch)).toBe(false);
    expect(parseCatalogId(catalogs[1].id)).toEqual({
      kind: "list",
      listId: FIRST,
      type: "movie",
      preset: "short",
    });
    expect(parseCatalogId(`${catalogs[0].id}--unknown`)).toBeNull();
  });

  it("names a single untitled IMDb watchlist Stremlist, like v1", () => {
    expect(catalogsWithoutExtra([list({ catalogTitle: "" })])).toEqual(
      both(FIRST, "Stremlist"),
    );
  });

  it("names untitled Lists after their Source list, never their position", () => {
    expect(
      catalogsWithoutExtra([
        list({ catalogTitle: "" }),
        second({ catalogTitle: "", sortOption: "title-asc" }),
      ]),
    ).toEqual([
      ...both(FIRST, "Stremlist IMDb Watchlist"),
      ...both(SECOND, "Stremlist IMDb Watchlist"),
    ]);
  });

  it("keeps the names of untitled Lists when Lists are added before them", () => {
    const imdb = list({ catalogTitle: "" });
    const before = buildManifestCatalogs([
      second({
        catalogTitle: "",
        provider: "simkl",
        sourceRef: "me/plantowatch",
      }),
      imdb,
    ]);
    const after = buildManifestCatalogs([
      list({
        id: "0f0e8a51-2d1c-4a39-9f43-2c1d3b0b8d11",
        catalogTitle: "",
        provider: "mdblist",
        sourceRef: "me/watchlist",
      }),
      second({
        catalogTitle: "",
        provider: "simkl",
        sourceRef: "me/plantowatch",
      }),
      { ...imdb, position: 2 },
    ]);
    const names = (catalogs: typeof before) =>
      catalogs.map((catalog) => `${catalog.id} ${catalog.name}`);
    expect(names(before)).toEqual([
      `wl-${SECOND}-movie Stremlist Simkl Plan to watch`,
      `wl-${SECOND}-series Stremlist Simkl Plan to watch`,
      `wl-${FIRST}-movie Stremlist IMDb Watchlist`,
      `wl-${FIRST}-series Stremlist IMDb Watchlist`,
    ]);
    expect(names(after).slice(2)).toEqual(names(before));
  });

  it("names a single untitled List of v2 after its Source list", () => {
    expect(
      catalogsWithoutExtra([
        list({ catalogTitle: "", sourceRef: "ls012345678" }),
      ]).map((catalog) => catalog.name),
    ).toEqual(["Stremlist IMDb List", "Stremlist IMDb List"]);
    expect(
      catalogsWithoutExtra([
        list({ catalogTitle: "", sourceRef: "imdb:top-rated-movies" }),
      ]).map((catalog) => catalog.name),
    ).toContain("Stremlist Top 250 Movies");
  });

  it("lets a user title win over the Source list name", () => {
    expect(
      catalogsWithoutExtra([
        list({ catalogTitle: " Picks " }),
        second({ catalogTitle: "" }),
      ]).map((catalog) => catalog.name),
    ).toEqual([
      "Stremlist Picks",
      "Stremlist Picks",
      "Stremlist IMDb Watchlist",
      "Stremlist IMDb Watchlist",
    ]);
  });

  it("leaves the Stremlist prefix out when the Account turns it off", () => {
    const names = (lists: ConfigList[], settings?: NewTitlesSettings) =>
      buildManifestCatalogs(lists, {
        newTitles: settings !== undefined,
        newTitlesSettings: settings,
        catalogNamePrefix: false,
      }).map((catalog) => catalog.name);
    expect(names([list({ catalogTitle: "" })])).toEqual([
      "IMDb Watchlist",
      "IMDb Watchlist",
    ]);
    expect(
      names([list({ catalogTitle: " Picks " }), second({ catalogTitle: "" })]),
    ).toEqual(["Picks", "Picks", "IMDb Watchlist", "IMDb Watchlist"]);
    expect(
      names([list({ displayMode: "movie" })], {
        ...DEFAULT_NEW_TITLES_SETTINGS,
        displayMode: "movie",
      }),
    ).toEqual(["New titles", "Leo Picks"]);
    expect(
      names([list({ displayMode: "movie" })], {
        ...DEFAULT_NEW_TITLES_SETTINGS,
        catalogTitle: "Fresh",
        displayMode: "movie",
      }),
    ).toEqual(["Fresh", "Leo Picks"]);
  });

  it.each([
    ["only the movie catalog when displayMode is movie", "movie", ["movie"]],
    [
      "only the series catalog when displayMode is series",
      "series",
      ["series"],
    ],
    ["both catalogs for an unknown displayMode", "bogus", ["movie", "series"]],
  ])("emits %s", (_case, displayMode, types) => {
    const stored = Object.assign(list(), { displayMode });
    expect(catalogsWithoutExtra([stored])).toEqual(
      both(FIRST, "Stremlist Leo Picks").filter((catalog) =>
        types.includes(catalog.type),
      ),
    );
  });

  describe("Discover only", () => {
    type Catalog = ReturnType<typeof buildManifestCatalogs>[number];
    const genreExtra = (catalog: Catalog) =>
      catalog.extra.find((extra) => extra.name === "genre");
    const hasSearch = (catalog: Catalog) =>
      catalog.extra.some((extra) => extra.name === "search");

    it("keeps the genre extra optional and search on by default", () => {
      const [catalog] = buildManifestCatalogs([list({ displayMode: "movie" })]);
      expect(genreExtra(catalog)?.isRequired).toBe(false);
      expect(genreExtra(catalog)?.options?.[0]).not.toBe("All");
      expect(hasSearch(catalog)).toBe(true);
    });

    it("requires the genre extra, offers All first and drops search", () => {
      const catalogs = buildManifestCatalogs([
        list({
          displayMode: "movie",
          catalogSettings: { discoverOnly: true, presets: ["rated"] },
          availableGenres: ["Drama"],
        }),
      ]);
      expect(catalogs.map((catalog) => catalog.id)).toEqual([
        `wl-${FIRST}-movie`,
        `wl-${FIRST}-movie--rated`,
      ]);
      for (const catalog of catalogs) {
        const genre = genreExtra(catalog);
        expect(genre?.isRequired).toBe(true);
        expect(genre?.options?.[0]).toBe("All");
        expect(genre?.options).toContain("Drama");
        expect(genre?.options?.filter((option) => option === "All")).toEqual([
          "All",
        ]);
        expect(hasSearch(catalog)).toBe(false);
      }
    });

    it("leaves the other Lists on the Home screen", () => {
      const [first, , other] = buildManifestCatalogs([
        list({ catalogSettings: { discoverOnly: true } }),
        second(),
      ]);
      expect(genreExtra(first)?.isRequired).toBe(true);
      expect(genreExtra(other)?.isRequired).toBe(false);
      expect(hasSearch(other)).toBe(true);
    });

    it("adds a required All genre to the New titles catalogs", () => {
      const settings: NewTitlesSettings = {
        ...DEFAULT_NEW_TITLES_SETTINGS,
        displayMode: "movie",
        catalogSettings: { discoverOnly: true, presets: ["short"] },
      };
      const catalogs = buildManifestCatalogs([], {
        newTitles: true,
        newTitlesSettings: settings,
      });
      expect(catalogs.map((catalog) => catalog.extra)).toEqual([
        [
          { name: "skip", isRequired: false },
          {
            name: "genre",
            isRequired: true,
            options: ["All"],
            optionsLimit: 1,
          },
        ],
        [
          { name: "skip", isRequired: false },
          {
            name: "genre",
            isRequired: true,
            options: ["All"],
            optionsLimit: 1,
          },
        ],
      ]);
      expect(
        buildManifestCatalogs([], {
          newTitles: true,
          newTitlesSettings: { ...settings, catalogSettings: {} },
        })[0].extra,
      ).toEqual([{ name: "skip", isRequired: false }]);
    });
  });
});
