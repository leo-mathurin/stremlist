/**
 * Watch tracking (ADR 0003): the Providers that can be a Destination, in the
 * order the configure page shows them.
 */
export const WATCH_PROVIDERS = [
  "trakt",
  "simkl",
  "mdblist",
  "bingers",
] as const;

export type WatchProviderId = (typeof WATCH_PROVIDERS)[number];
export type ActivityKind = "watched" | "watchlist";

export function isWatchProvider(provider: string): provider is WatchProviderId {
  return (WATCH_PROVIDERS as readonly string[]).includes(provider);
}

/** Why the last write to a Destination failed, until the next success. */
export type WatchDestinationError = "not_found" | "needs_renewal" | "gave_up";

export interface WatchedTitleRef {
  imdbId: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
}

/** A connected Provider that can receive watched titles. */
export interface WatchDestinationStatus {
  provider: WatchProviderId;
  enabled: boolean;
  watchlistEnabled: boolean;
  lastKind: ActivityKind;
  /**
   * Trakt while Stremio's own Trakt integration is connected: it gets
   * nothing, so a play is never written twice.
   */
  paused: boolean;
  lastTitle: WatchedTitleRef | null;
  lastSuccessAt: string | null;
  lastError: WatchDestinationError | null;
  lastErrorAt: string | null;
  /** The title of the last failed write, with its name when it is known. */
  lastErrorTitle: (WatchedTitleRef & { name?: string }) | null;
  /** Titles waiting for their turn or a retry. */
  pending: number;
}

export interface WatchTrackingStatus {
  consented: boolean;
  /** Watch tracking needs a Stremio link. */
  stremioLinked: boolean;
  /** Stremio's own Trakt integration is connected on the linked account. */
  stremioTrakt: boolean;
  destinations: WatchDestinationStatus[];
}
