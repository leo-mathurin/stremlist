export const CATALOG_PRESETS = [
  { id: "short", label: "90 min or less" },
  { id: "rated", label: "Top rated" },
  { id: "shuffle", label: "Shuffle" },
] as const;

export type CatalogPreset = (typeof CATALOG_PRESETS)[number]["id"];

export const WATCH_SOURCES = ["stremio", "trakt", "simkl", "mdblist"] as const;
export type WatchSource = (typeof WATCH_SOURCES)[number];

export interface CatalogSettings {
  /** Show only the Titles that have at least one of these genres. */
  genres?: string[];
  /** Hide the Titles that have any of these genres. */
  excludedGenres?: string[];
  /** Older configurations use true for Stremio alone. */
  hideWatched?: true | WatchSource[];
  decade?: number;
  maxRuntime?: number;
  minRating?: number;
  /**
   * Hide Titles whose release date is in the future. With "digital", also
   * hide recent movies until they come out to stream or buy in any country.
   */
  hideUnreleased?: true | "digital";
  presets?: CatalogPreset[];
  /**
   * Show the Catalogs only in Stremio Discover: not on the Home screen, and
   * not in search. Stremio hides from Home every Catalog with a required
   * extra, so the manifest makes the genre extra required.
   */
  discoverOnly?: true;
}

/**
 * The first genre option of a Discover-only Catalog. Stremio Discover selects
 * it by default; it keeps the List's own sort and filters.
 */
export const DISCOVER_DEFAULT_OPTION = "All";

const CATALOG_FILTER_KEYS = [
  "genres",
  "excludedGenres",
  "decade",
  "maxRuntime",
  "minRating",
  "hideUnreleased",
] as const satisfies readonly (keyof CatalogSettings)[];

export type CatalogFilterKey = (typeof CATALOG_FILTER_KEYS)[number];

export function countCatalogFilters(settings: CatalogSettings) {
  return CATALOG_FILTER_KEYS.filter((key) => settings[key] !== undefined)
    .length;
}

const currentDecade = Math.floor(new Date().getFullYear() / 10) * 10;
export const CATALOG_DECADES = Array.from(
  { length: (currentDecade - 1880) / 10 + 1 },
  (_, index) => `${currentDecade - index * 10}s`,
);
