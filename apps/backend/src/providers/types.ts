import type { DisplayMode } from "@stremlist/shared/constants";
import type { ConnectionSource, ProviderId } from "@stremlist/shared/providers";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import type { StremioMeta } from "@stremlist/shared/stremio.types";

/**
 * IDs that a Provider gives for an entry, used by the ID resolver to find the
 * Title's IMDb ID when the Provider does not give it (ADR 0002).
 */
export interface ExternalIds {
  /** Letterboxd's stable entry identity and public film slug. */
  letterboxd?: { uid: string; slug: string };
  tmdb?: { id: number; type: "movie" | "series" };
  trakt?: number;
  simkl?: number;
  /** JustWatch title node ID, e.g. "tm92641". */
  justwatch?: string;
  /**
   * JustWatch site path such as "/fr/film/inception", when the Provider links
   * to JustWatch without a node ID (SensCritique).
   */
  justwatchPath?: string;
  /** SensCritique product ID. */
  senscritique?: number;
}

/** One entry of a Source list, before ID resolution and enrichment. */
export interface SourceEntry {
  /** The Title's IMDb ID, when the Provider gives it. */
  imdbId?: string;
  externalIds?: ExternalIds;
  type?: "movie" | "series";
  title?: string;
  originalTitle?: string;
  year?: number;
  directors?: string[];
  runtimeMinutes?: number;
  /**
   * The Title's page on the Provider. When set, the catalog description
   * links back to it (Simkl's terms ask for a link on every item).
   */
  sourceUrl?: string;
  /**
   * When the Title joined the Source list (added, watched or collected), as
   * an ISO date. Merged Lists sort their Source lists together by it; set it
   * wherever `sourceHasAddedDates` says the Source list has dates.
   */
  addedAt?: string;
  /**
   * When the show's latest episode aired, as an ISO date (Trakt Up Next).
   * The "Release Date" sort uses it in place of the Title's release date.
   */
  latestEpisodeAt?: string;
  /**
   * Runtime in minutes of the show's next unwatched episode (Trakt and
   * MDBList Up Next). Runtime sorts and filters use it in place of the
   * Title's typical runtime.
   */
  nextEpisodeRuntimeMinutes?: number;
  /**
   * Full Stremio metadata, when the Provider already gives everything (IMDb).
   * Entries with `meta` skip the shared enrichment step.
   */
  meta?: StremioMeta;
}

/**
 * The cache key under which the ID resolver remembers an entry's IMDb ID. An
 * entry without one (and without `imdbId`) cannot be resolved.
 */
export interface ResolutionKey {
  namespace: string;
  externalId: string;
}

/** Entries of a Source list, in canonical order: oldest added first. */
export interface SourceSnapshot {
  entries: SourceEntry[];
  /**
   * False when the read stopped before the end of the Source list (a page or
   * item cap). The entries are still served, but the read is not a complete
   * synchronization, so it never counts for detection (ADR 0007).
   */
  complete: boolean;
  /**
   * True when the read stopped because the Provider's request queue was
   * long (Letterboxd), not at a cap: the next read comes soon and resumes
   * from the pages read so far.
   */
  interrupted?: boolean;
  /**
   * True when the Provider gave only the first items because the read had
   * no Connection (Trakt's visitor depth). `complete` is then false, and a
   * read with a Connection gives the whole Source list.
   */
  visitorCapped?: boolean;
  /** True when a single-page `firstPage` read stopped with more pages left. */
  hasMore?: boolean;
}

/** The items of a paginated read, and whether it reached the last page. */
export interface PagedRead<T> {
  items: T[];
  complete: boolean;
}

export type SourceValidation =
  | {
      ok: true;
      /** Normalized reference to store (for example a resolved user ID). */
      ref: string;
      suggestedTitle?: string;
      defaultDisplayMode?: DisplayMode;
    }
  | { ok: false; reason: SourceProblemReason };

/**
 * Thrown when a Source list cannot be read. Every reason except "unavailable"
 * is an expected state that the catalog shows as an information card instead
 * of a server error.
 */
export class SourceUnavailableError extends Error {
  readonly reason: SourceProblemReason;

  /**
   * `cause` keeps the failure behind an "unavailable" read (an HttpError, a
   * timeout), so the monitor can tell a Provider outage from Stremlist's own
   * failures.
   */
  constructor(
    reason: SourceProblemReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SourceUnavailableError";
    this.reason = reason;
  }
}

/** The Connection of a read that needs one. */
export function requireConnection(ctx: ProviderContext, message: string) {
  if (!ctx.connection) {
    throw new SourceUnavailableError("needs_connection", message);
  }
  return ctx.connection;
}

/**
 * The Provider's shared request queue is long (Letterboxd): the read waits
 * its turn. The Source list is fine, so this is no failed refresh.
 */
export class SourceBusyError extends SourceUnavailableError {
  /** Estimated time until the rest of the read is sent. */
  readonly waitMs: number;
  /** When to ask again with `ticket`, or null to ask at any time. */
  readonly retryMs: number | null;
  /** The read's place in the queue, kept when it asks again. */
  readonly ticket: string | null;

  constructor(
    waitMs: number,
    {
      retryMs = null,
      ticket = null,
    }: { retryMs?: number | null; ticket?: string | null } = {},
    message = "The Provider is busy",
  ) {
    super("unavailable", message);
    this.name = "SourceBusyError";
    this.waitMs = waitMs;
    this.retryMs = retryMs;
    this.ticket = ticket;
  }
}

/** The Provider does not know the Title of an Action. */
export class UnknownTitleError extends Error {
  constructor(provider: ProviderId, imdbId: string) {
    super(`${provider} does not know ${imdbId}`);
    this.name = "UnknownTitleError";
  }
}

/**
 * The Provider cannot apply the Action to the Title as it is now, and a new
 * try gives the same result. The message tells the user why.
 */
export class ActionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionRefusedError";
  }
}

export class ConnectionExpiredError extends Error {
  constructor(provider: ProviderId) {
    super(`The ${provider} connection expired; the user must connect again`);
    this.name = "ConnectionExpiredError";
  }
}

/** The user disconnected or connected again while a read was running. */
export class ConnectionReplacedError extends ConnectionExpiredError {}

/** IMDb rejected a reverse first-page sort; callers fall back to a full read. */
export class ReversePageUnsupportedError extends Error {
  constructor() {
    super("IMDb reverse first-page sort is unsupported for this source");
    this.name = "ReversePageUnsupportedError";
  }
}

/** Valid OAuth tokens for one Connection, refreshed when needed. */
export interface ConnectionAccess {
  /**
   * The Account that owns the Connection. Adapters that keep per-Connection
   * state between reads (Simkl's sync snapshot) store it under this ID.
   */
  accountId: string;
  provider: ProviderId;
  username: string | null;
  /**
   * Identifies the authorization behind this access. A reconnect gives a
   * new one, even to the same Provider user; a token refresh keeps it.
   * State kept between reads belongs to one authorization.
   */
  authorization: string;
  getAccessToken(): Promise<string>;
  /**
   * The Provider refused the tokens that this access gave: the configure
   * page asks to connect again. Never throws.
   */
  reportRefused(): Promise<void>;
  /** A read that needs the Connection worked with this access. Never throws. */
  reportWorking(): Promise<void>;
}

/** The end of a Source list, by the order its entries were added in. */
export type EntriesEnd = "oldest" | "newest";

export interface ProviderContext {
  /** A user-requested refresh must revalidate cached public Provider pages. */
  forceRefresh?: boolean;
  /** Ignore adapter-local cached reads older than this epoch timestamp (ms). */
  minFetchedAt?: number;
  /** Read only the first page in added_at order (asc or desc) when supported. */
  firstPage?: { reverse: boolean };
  /**
   * Called with the entries at one end of a Source list, in list order, when
   * they are known before the rest.
   */
  onFirstEntries?: (entries: SourceEntry[], end: EntriesEnd) => void;
  /** The end that `onFirstEntries` waits for; entries of the other are ignored. */
  firstEnd?: EntriesEnd;
  /**
   * The Connection to read through, or null. Null for Accounts without a
   * Connection and for requests that come through a Legacy alias.
   */
  connection: ConnectionAccess | null;
}

/** What a Connection's user already has, used to render Action entries. */
export interface Membership {
  /** IMDb IDs in the Provider's watchlist. */
  watchlist: string[];
  /** IMDb IDs of watched movies and of shows with at least one watched episode. */
  watched: string[];
  /** Watched episodes as "tt…:season:episode". */
  watchedEpisodes: string[];
  /** IMDb ID to rating from 1 to 10. */
  ratings: Record<string, number>;
}

const RATINGS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

type Rating = (typeof RATINGS)[number];

/** The value as a Rating, or null when it is not an integer from 1 to 10. */
export function toRating(value: unknown) {
  return RATINGS.find((rating) => rating === value) ?? null;
}

export type ActionIntent =
  | { kind: "watchlist"; add: boolean; preserveExistingStatus?: true }
  | { kind: "watched"; add: boolean; watchedAt?: string }
  | { kind: "rating"; rating: Rating | null };

export interface ActionTarget {
  imdbId: string;
  type: "movie" | "series";
  /** For series: the episode, when the Action is about one episode. */
  episode?: { season: number; episode: number };
  /**
   * For series, instead of `episode`: several episodes in one write, as
   * Watch tracking sends a series marked at once. Watched writes only.
   */
  episodes?: { season: number; episode: number }[];
}

/** The episodes that an Action names, if any. */
export function targetEpisodes(target: ActionTarget) {
  return target.episodes ?? (target.episode ? [target.episode] : []);
}

export interface ProviderActions {
  getWatchHistory?(
    connection: ConnectionAccess,
  ): Promise<Pick<Membership, "watched" | "watchedEpisodes">>;
  getMembership(connection: ConnectionAccess): Promise<Membership>;
  perform(
    connection: ConnectionAccess,
    intent: ActionIntent,
    target: ActionTarget,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * Source list refs whose content an Action of this kind changes, so their
   * cached Catalogs can be marked stale (for example "me/watchlist").
   */
  affectedSources(intent: ActionIntent): string[];
}

/** Turns entries without an IMDb ID into IMDb IDs. See titles/resolver.ts. */
export interface ResolverStrategy {
  name: string;
  /** Smaller batches bound paced lookups without splitting other strategies. */
  batchSize?: number;
  /**
   * Batches to run at once while someone waits for the read. All but the
   * first run only with send slots that are free now.
   */
  parallelBatches?: number;
  /**
   * The Provider whose API this strategy calls, if any. The resolver skips
   * the strategy while that Provider's kill switch is on.
   */
  provider?: ProviderId;
  /**
   * Resolve the given entries. Returns a map from the entry's index in the
   * input array to its IMDb ID. Omitted entries have no match. A null result
   * means that the lookup failed and must be tried again.
   */
  resolve(entries: SourceEntry[]): Promise<Map<number, string | null>>;
}

/** OAuth 2 authorization code flow (with PKCE) for a Provider's Connection. */
export interface OAuthConfig {
  authorizeUrl: string;
  tokenUrl: string;
  /** Reads the client ID from the environment; undefined = not configured. */
  clientId(): string | undefined;
  clientSecret?(): string | undefined;
  scopes?: string[];
  /**
   * Parameters that the Provider needs on the authorize URL and on every
   * token request, such as Bingers' `resource` (RFC 8707).
   */
  extraParams?: Record<string, string>;
  /**
   * Revoke the Connection's grant when the user disconnects (best effort).
   * Each Provider chooses the token to send.
   */
  revoke?(accessToken: string, refreshToken?: string | null): Promise<void>;
  /** The Provider username to show on the configure page. */
  fetchUsername?(accessToken: string): Promise<string | null>;
}

export interface ProviderAdapter {
  id: ProviderId;
  /** How long a cached Catalog of this Provider stays fresh. */
  freshnessMs: number;
  /**
   * Freshness for one Source list, when it differs by list (for example a
   * public chart read on a shared app quota). Defaults to `freshnessMs`.
   */
  freshnessFor?(ref: string): number;
  /**
   * Reads wait in a shared request queue (Letterboxd). A Stremio request
   * then serves a stale Catalog at once and reads in the background, and
   * waits at most 10 s for a Catalog it does not have.
   */
  queuedReads?: boolean;
  /**
   * Check (and normalize) a Source list reference before it is saved. Throws
   * SourceUnavailableError or ConnectionExpiredError like `fetchSource`.
   */
  validateSource(ref: string, ctx: ProviderContext): Promise<SourceValidation>;
  /** Read a Source list. Throws SourceUnavailableError for expected failures. */
  fetchSource(ref: string, ctx: ProviderContext): Promise<SourceSnapshot>;
  /** The resolver cache key for an entry that has no IMDb ID. */
  resolutionKey?(entry: SourceEntry): ResolutionKey | null;
  /** Ordered ID resolution strategies for this Provider's entries. */
  resolverStrategies?: ResolverStrategy[];
  actions?: ProviderActions;
  account?: Pick<OAuthConfig, "revoke" | "fetchUsername">;
  oauth?: OAuthConfig;
  /**
   * Source lists that this Account's Connection unlocks besides the static
   * CONNECTION_SOURCES (the user's own lists, imported lists…).
   */
  listConnectionSources?(
    connection: ConnectionAccess,
  ): Promise<ConnectionSource[]>;
  /**
   * After a disconnect: forget what the adapter keeps in memory for this
   * Account's Connection. Its R2 objects are deleted with the Connection's
   * prefix.
   */
  forgetConnection?(accountId: string): void;
}
