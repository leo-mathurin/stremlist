import type { WatchSource } from "./catalog-settings";
import type { TitleType } from "./constants";
import type { ListCatalog } from "./manifest-catalogs";
import type { SourceId } from "./providers";
import type { QueuedAnswer } from "./provider-queue";
import type { SourceProblemReason } from "./source-problems";

/** One Title of a Catalog preview: only what a poster tile needs. */
export interface PreviewTitle {
  id: string;
  type: TitleType;
  name: string;
  /** The IMDb poster (Cinemeta's when IMDb has none). */
  poster: string | null;
  /**
   * The TMDB poster, so the page can show either source without a new
   * preview. Null when TMDB has none or did not answer in time; absent from
   * an older backend.
   */
  tmdbPoster?: string | null;
  /** The TheTVDB poster, with the same rules as `tmdbPoster`. */
  tvdbPoster?: string | null;
  releaseInfo: string | null;
}

/** One Catalog that a List adds to Stremio, with its first Titles. */
export interface CatalogPreviewRow extends ListCatalog {
  /** Titles in this Catalog, after the List's filters. */
  total: number;
  /** Visible titles of each type in a mixed catalog, including later pages. */
  typeCounts?: Record<TitleType, number>;
  /** The first Titles, in the order that Stremio shows them. */
  titles: PreviewTitle[];
}

/** An entry of the Source list without an IMDb ID yet (CONTEXT.md). */
export interface PreviewUnresolvedEntry {
  title: string | null;
  year: number | null;
  type: TitleType | null;
  /** A page about the entry (its Provider, JustWatch or TMDB), when known. */
  url: string | null;
}

export interface CatalogPreview {
  ok: true;
  /** Titles of the Source list that Stremlist can show. */
  titleCount: number;
  /**
   * Titles of each type, before filters. A type that the List's display mode
   * hides is not in `catalogs`, but the page can say how many it hides.
   */
  typeCounts: { movie: number; series: number };
  catalogs: CatalogPreviewRow[];
  watched?: {
    missingSources?: WatchSource[];
    count: number;
    examples: PreviewTitle[];
    status: "ok" | "unlinked" | "unavailable" | "partial";
  };
  unresolved: {
    count: number;
    /** Unresolved entries that Stremlist did not check yet. */
    notCheckedYet: number;
    /** The first Unresolved entries, in Source list order. */
    entries: PreviewUnresolvedEntry[];
  };
  /** Titles with an IMDb ID but no details yet, so they are not shown. */
  withoutDetails: number;
  /**
   * Source lists of a merged List that could not be read, so their Titles
   * are not in the preview (Stremio leaves them out too). Absent when all
   * were read.
   */
  sourceProblems?: PreviewSourceProblem[];
}

/**
 * The first Titles of a List, sent before the whole preview when the request
 * has `firstTitles`. The answer is then one JSON value per line, and the last
 * line is the `CatalogPreviewResponse`. A Catalog without Titles here may
 * still have some later in the list.
 */
export interface FirstTitlesPreview {
  partial: true;
  catalogs: (ListCatalog & Pick<CatalogPreviewRow, "titles">)[];
}

/** A Source list of a merged List that the preview could not read. */
export interface PreviewSourceProblem extends SourceId {
  reason: SourceProblemReason;
}

interface CatalogPreviewProblem {
  ok: false;
  reason: SourceProblemReason;
  /** In a merged List, the Source list that has the problem. */
  source?: SourceId;
}

/**
 * A Source list of the List waits in its Provider's queue: ask again after
 * `retryMs` with the ticket.
 */
export type CatalogPreviewResponse =
  | CatalogPreview
  | CatalogPreviewProblem
  | QueuedAnswer;

/** Most Titles in one page of the full preview of a Catalog. */
export const CATALOG_TITLES_PAGE_SIZE = 60;

/** One page of the Titles of one Catalog, from an offset. */
export interface CatalogTitlesPage {
  ok: true;
  /** Titles in this Catalog, after the List's filters. */
  total: number;
  /** At most `CATALOG_TITLES_PAGE_SIZE` Titles, in the order of Stremio. */
  titles: PreviewTitle[];
}

export type CatalogTitlesResponse =
  | CatalogTitlesPage
  | CatalogPreviewProblem
  | QueuedAnswer;
