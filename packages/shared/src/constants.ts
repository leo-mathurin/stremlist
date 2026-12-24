import type { StremioManifest } from "./stremio.types";

export const APP_NAME = "Stremlist";
export const ADDON_VERSION = "2.31.16";
export const APP_DESCRIPTION = "Your watchlists and lists, all in Stremio";

export const SORT_OPTIONS = [
  { value: "added_at-asc", label: "Date Added (Oldest First)" },
  { value: "added_at-desc", label: "Date Added (Newest First)" },
  { value: "random", label: "Random" },
  { value: "title-asc", label: "Title (A-Z)" },
  { value: "title-desc", label: "Title (Z-A)" },
  { value: "year-desc", label: "Release Year (Newest First)" },
  { value: "year-asc", label: "Release Year (Oldest First)" },
  { value: "released-desc", label: "Release Date (Newest First)" },
  { value: "released-asc", label: "Release Date (Oldest First)" },
  { value: "rating-desc", label: "IMDb Rating (Highest First)" },
  { value: "rating-asc", label: "IMDb Rating (Lowest First)" },
  { value: "runtime-asc", label: "Runtime (Shortest First)" },
  { value: "runtime-desc", label: "Runtime (Longest First)" },
] as const;

export const DEFAULT_SORT_OPTION = "added_at-asc";

export const DISPLAY_MODE_OPTIONS = [
  { value: "split", label: "Movies & TV shows" },
  { value: "mixed", label: "Movies & TV shows together" },
  { value: "movie", label: "Movies only" },
  { value: "series", label: "TV shows only" },
] as const;

export const DEFAULT_DISPLAY_MODE = "split";

export type DisplayMode = (typeof DISPLAY_MODE_OPTIONS)[number]["value"];

export type CatalogType = Exclude<DisplayMode, "split">;
export type TitleType = "movie" | "series";

export type SortField =
  | "added_at"
  | "random"
  | "title"
  | "year"
  | "released"
  | "rating"
  | "runtime";
export type SortOrder = "asc" | "desc";
export interface SortOptions {
  by: SortField;
  order: SortOrder;
}

export const DEFAULT_SORT_OPTIONS: SortOptions = {
  by: "added_at",
  order: "asc",
};

const VALID_SORT_FIELDS: readonly SortField[] = [
  "title",
  "year",
  "released",
  "rating",
  "runtime",
  "added_at",
  "random",
];
const VALID_SORT_ORDERS: readonly SortOrder[] = ["asc", "desc"];

function isSortField(value: string | undefined): value is SortField {
  return VALID_SORT_FIELDS.some((field) => field === value);
}

function isSortOrder(value: string | undefined): value is SortOrder {
  return VALID_SORT_ORDERS.some((order) => order === value);
}

export function parseSortOption(sortOption: string | null | undefined) {
  if (!sortOption) return DEFAULT_SORT_OPTIONS;

  const [by, order] = sortOption.split("-");
  if (!isSortField(by)) {
    return DEFAULT_SORT_OPTIONS;
  }
  if (!isSortOrder(order)) {
    return { by, order: "asc" } satisfies SortOptions;
  }

  return { by, order } satisfies SortOptions;
}

const ACCOUNT_ID_SOURCE = String.raw`sl_[0-9A-Za-z]{22}`;
export const ACCOUNT_ID_PATTERN = new RegExp(`^${ACCOUNT_ID_SOURCE}$`);

/** An IMDb user ID, also the form of a Legacy alias. */
export const IMDB_UR_ID_SOURCE = String.raw`ur\d{4,}`;
export const IMDB_LS_ID_SOURCE = String.raw`ls\d+`;
export const IMDB_P_HANDLE_SOURCE = String.raw`p\.[a-zA-Z0-9]+`;
const IMDB_TITLE_ID_SOURCE = String.raw`tt\d+`;

/** A Title's IMDb ID (ADR 0002). */
export const IMDB_TITLE_ID_PATTERN = new RegExp(`^${IMDB_TITLE_ID_SOURCE}$`);

/** The value when it is a Title's IMDb ID (`tt…`), else undefined. */
export function asImdbId(value: unknown) {
  return typeof value === "string" && IMDB_TITLE_ID_PATTERN.test(value)
    ? value
    : undefined;
}

export const IMDB_LIST_ID_PATTERN = new RegExp(`^${IMDB_LS_ID_SOURCE}$`);
export const IMDB_USER_ID_PATTERN = new RegExp(
  `^(${IMDB_UR_ID_SOURCE}|${IMDB_P_HANDLE_SOURCE})$`,
);
export const IMDB_WATCHLIST_SOURCE_ID_PATTERN = new RegExp(
  `^(${IMDB_UR_ID_SOURCE}|${IMDB_LS_ID_SOURCE}|${IMDB_P_HANDLE_SOURCE})$`,
);
/**
 * The stored reference of an IMDb user's ratings: the user, then `/ratings`.
 * The suffix keeps it apart from the bare user ID of a watchlist.
 */
export const IMDB_RATINGS_REF_PATTERN = new RegExp(
  `^(${IMDB_UR_ID_SOURCE}|${IMDB_P_HANDLE_SOURCE})/ratings$`,
);

const LEGACY_ALIAS_SOURCE = String.raw`ur[0-9A-Za-z]+|${IMDB_P_HANDLE_SOURCE}|${IMDB_LS_ID_SOURCE}`;
export const LEGACY_ALIAS_PATTERN = new RegExp(`^(?:${LEGACY_ALIAS_SOURCE})$`);

/** An Addon URL key: a generated Account ID or a Legacy alias. */
export const ACCOUNT_KEY_SOURCE = `${ACCOUNT_ID_SOURCE}|${LEGACY_ALIAS_SOURCE}`;
export const ACCOUNT_KEY_PATTERN = new RegExp(`^(?:${ACCOUNT_KEY_SOURCE})$`);

/** The longest pasted link that the link check reads. */
export const SOURCE_LINK_MAX_LENGTH = 500;

/**
 * The longest stored Source list reference. Every link that the link check
 * accepts fits: the longest is a Letterboxd share link, whose encrypted
 * reference is at most about 700 characters for a 500-character link.
 */
export const SOURCE_REF_MAX_LENGTH = 1000;

export const FACEBOOK_EXTERNAL_HIT_USER_AGENT = "facebookexternalhit/1.1";

export const BASE_MANIFEST: StremioManifest = {
  id: "com.stremlist",
  version: ADDON_VERSION,
  name: APP_NAME,
  description: APP_DESCRIPTION,
  resources: [
    "catalog",
    {
      name: "meta",
      types: ["movie"],
      idPrefixes: ["tt"],
    },
  ],
  types: ["movie", "series"],
  catalogs: [
    {
      id: "stremlist-movies",
      name: "Stremlist Movies",
      type: "movie",
    },
    {
      id: "stremlist-series",
      name: "Stremlist Series",
      type: "series",
    },
  ],
  logo: "https://stremlist.com/icon.png",
  stremioAddonsConfig: {
    issuer: "https://stremio-addons.net",
    signature:
      "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..81R8QZsncjN9z_gXwNb1FA.Ysga_7EOTMFkAfRM72KLk_Xh-ov7bsGnDKkY0o7o9E7-lq2iJxhV0e7lrjYlMu9AZ9iWq0ykzNWdb1dIyW3hMD1vxTXxECwZBB-xRTEOpd0WtxC5i9-lnkeR8rWNYi5k.xiC9NzARzz3fvJgucBh4SQ",
  },
  behaviorHints: {
    configurable: true,
    configurationRequired: false,
  },
  config: [
    {
      key: "rpdbApiKey",
      type: "password",
      title: "RPDB API Key (Optional)",
    },
  ],
};
