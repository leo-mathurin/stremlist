import type { CatalogSettings } from "./catalog-settings";
import type { CatalogType, DisplayMode, TitleType } from "./constants";
import type { ListSource } from "./list-merge";
import type { NewTitlesSort } from "./manifest-catalogs";
import type { MetadataLanguage } from "./metadata-language";
import type { PosterSource } from "./poster";
import type { ProviderId } from "./providers";
import type { ListSyncStatuses } from "./sync-status";

export interface CatalogData {
  metas: StremioMeta[];
}

/** Genres of Titles, by Title type. */
export interface TitleGenres {
  movie: string[];
  series: string[];
}

/** One List of an Account, as the configure page and the API see it. */
export interface ConfigList {
  id: string;
  provider: ProviderId;
  sourceRef: string;
  catalogTitle: string;
  sortOption: string;
  displayMode: DisplayMode;
  position: number;
  availableGenres?: string[];
  /**
   * The genres of each Source list's cached Titles, by type, in the order of
   * `listSources`; null when nothing is cached for it yet.
   */
  sourceGenres?: (TitleGenres | null)[];
  catalogSettings?: CatalogSettings;
  /**
   * More Source lists merged into this List after `provider`/`sourceRef`.
   * Absent for a List with one Source list.
   */
  mergedSources?: ListSource[];
  /** The label of the first Source list (see `ListSource.label`). */
  sourceLabel?: string;
}

export interface ConnectionSummary {
  provider: ProviderId;
  username: string | null;
  connectedAt: string;
  /** Since when the Provider refuses this Connection, or null. */
  needsRenewalSince: string | null;
}

/**
 * How an Addon URL reaches its Account: "private" through the Account ID,
 * "legacy" through a Legacy alias (`ur…`), which anyone can guess (ADR 0001).
 */
export type AddonAccess = "private" | "legacy";

/**
 * The Stremio account linked to an Account, which a save updates without a
 * reinstall. Its session key stays on the server.
 */
export interface StremioLink {
  /** The Stremio account's email, when Stremio gave it. */
  email: string | null;
}

/** The state of the "New titles" catalog of an Account (ADR 0007). */
export interface NewTitlesSummary {
  /** Detected Titles that the Lists still contain, one per Title. */
  detected: number;
  /** The most recent detection, or null before the first one. */
  latestDetectedAt: string | null;
  /** Lists without a Baseline yet: every read failed or was cut short. */
  waitingLists: number;
}

/** The settings of the Account's built-in detection list. */
export interface NewTitlesSettings {
  catalogTitle: string;
  sortOption: NewTitlesSort;
  displayMode: DisplayMode;
  /** The number of provider Lists before this List. */
  position: number;
  catalogSettings?: CatalogSettings;
}

/**
 * The sync status of an Account's Lists and its Connections. The configure
 * page gets it with the config, after "Refresh now" and from its polls.
 */
export interface AccountSyncSnapshot {
  /** Sync status of each Source list of each List. */
  syncStatus: ListSyncStatuses;
  connections: ConnectionSummary[];
  /**
   * The Lists whose read waits in a Provider's queue (Letterboxd), by List
   * ID: the Provider, and when the read should end (ISO date). Lists that do
   * not wait are left out. Absent in an answer of an older backend.
   */
  readQueue?: Record<string, { provider: ProviderId; readyAt: string }>;
}

export interface AccountConfigResponse extends AccountSyncSnapshot {
  access: AddonAccess;
  /** The Account ID; only returned for private access. */
  accountId: string | null;
  rpdbApiKey: string | null;
  /** Absent in an answer of an older backend: IMDb. */
  posterSource?: PosterSource;
  /** Absent in an answer of an older backend: en-US. */
  metadataLanguage?: MetadataLanguage;
  /**
   * Whether Catalog names start with "Stremlist". Absent in an answer of an
   * older backend: true.
   */
  catalogNamePrefix?: boolean;
  lists: ConfigList[];
  actions: { enabled: boolean; providers: ProviderId[] };
  newTitles: {
    enabled: boolean;
    settings?: NewTitlesSettings;
    /** Null when the detection history cannot be read right now. */
    summary: NewTitlesSummary | null;
  };
  lastFetchedAt: string;
  cooldownSeconds: number;
  /** The linked Stremio account; always null for a Legacy alias. */
  stremio: StremioLink | null;
}

export interface ConfigListInput {
  id?: string;
  provider: ProviderId;
  sourceRef: string;
  catalogTitle?: string;
  sortOption: string;
  displayMode?: DisplayMode;
  position?: number;
  catalogSettings?: CatalogSettings;
  mergedSources?: ListSource[];
  sourceLabel?: string;
}

export interface AccountConfigInput {
  rpdbApiKey?: string;
  /** Omitted: keep the saved source (IMDb for a new Account). */
  posterSource?: PosterSource;
  /** Omitted: keep the saved language (`en-US` for a new Account). */
  metadataLanguage?: MetadataLanguage;
  /** Omitted: keep the saved choice (true for a new Account). */
  catalogNamePrefix?: boolean;
  lists: ConfigListInput[];
  actions?: { enabled: boolean; providers: ProviderId[] };
  newTitles?: { enabled: boolean; settings?: NewTitlesSettings };
}

export interface StremioMeta {
  id: string;
  name: string;
  poster: string | null;
  posterShape: "poster" | "square" | "landscape";
  background?: string;
  logo?: string;
  type: TitleType;
  genres: string[];
  description: string;
  imdbRating?: string;
  releaseInfo?: string;
  director?: string[];
  cast?: string[];
  runtime?: string;
  released?: string;
}

/**
 * A Title as Stremio receives it from a catalog or meta route. When the
 * Account lets Stremio supply descriptions, `description` is omitted.
 */
export type StremioCatalogMeta = Omit<StremioMeta, "description"> & {
  description?: string;
};

export interface StremioCatalog {
  id: string;
  name: string;
  type: CatalogType;
  extra?: {
    name: "skip" | "genre" | "search";
    isRequired?: boolean;
    options?: string[];
    optionsLimit?: number;
  }[];
}

export interface StremioResource {
  name: string;
  types: string[];
  idPrefixes?: string[];
}

export interface StremioConfigOption {
  key: string;
  type: "select" | "text" | "password" | "checkbox";
  title: string;
  options?: string[];
  default?: string;
}

export interface StremioStream {
  name: string;
  title?: string;
  description?: string;
  externalUrl?: string;
  url?: string;
  behaviorHints?: { notWebReady?: boolean; bingeGroup?: string };
}

export interface StremioManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  resources: (string | StremioResource)[];
  types: string[];
  catalogs: StremioCatalog[];
  logo: string;
  behaviorHints: {
    configurable: boolean;
    configurationRequired: boolean;
  };
  config?: StremioConfigOption[];
  stremioAddonsConfig?: {
    issuer: string;
    signature: string;
  };
  selfUrl?: string;
}
