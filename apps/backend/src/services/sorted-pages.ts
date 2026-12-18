import type { TitleType } from "@stremlist/shared/constants";
import { z } from "zod";
import { CATALOG_PAGE_SIZE, LARGE_CATALOG_SIZE } from "./catalog-pages";
import type { CatalogSort } from "./catalog-sort";
import { sortCatalog } from "./catalog-sort";
import type { SourceMeta } from "./list-cache";
import { toFilterableMeta } from "./merged-lists";

const SORTED_PAGES_FORMAT_VERSION = 1;
export const SORTED_PAGES_MIN_SIZE = LARGE_CATALOG_SIZE;
const SORT_BLOCK_SIZE = 2;
const realSetTimeout = globalThis.setTimeout;

/** Yields to the event loop so pending HTTP responses and I/O run first. */
export function yieldToEventLoop() {
  return new Promise<void>((resolve) => {
    realSetTimeout(resolve, 0);
  });
}

export const PREPARED_SORT_KEYS = [
  "title-asc",
  "title-desc",
  "year-asc",
  "year-desc",
  "rating-asc",
  "rating-desc",
  "released-asc",
  "released-desc",
  "runtime-asc",
  "runtime-desc",
  "random",
  "released-asc:added_at-desc",
  "released-desc:added_at-desc",
  "runtime-asc:added_at-desc",
  "runtime-desc:added_at-desc",
  "added_at-asc",
  "added_at-desc",
] as const;

export type PreparedSortKey = (typeof PREPARED_SORT_KEYS)[number];

const PREPARED_SORT_SPECS: readonly {
  key: PreparedSortKey;
  sort: CatalogSort;
}[] = [
  { key: "title-asc", sort: { by: "title", order: "asc" } },
  { key: "title-desc", sort: { by: "title", order: "desc" } },
  { key: "year-asc", sort: { by: "year", order: "asc" } },
  { key: "year-desc", sort: { by: "year", order: "desc" } },
  { key: "rating-asc", sort: { by: "rating", order: "asc" } },
  { key: "rating-desc", sort: { by: "rating", order: "desc" } },
  { key: "released-asc", sort: { by: "released", order: "asc" } },
  { key: "released-desc", sort: { by: "released", order: "desc" } },
  { key: "runtime-asc", sort: { by: "runtime", order: "asc" } },
  { key: "runtime-desc", sort: { by: "runtime", order: "desc" } },
  { key: "random", sort: { by: "random", order: "asc" } },
  {
    key: "released-asc:added_at-desc",
    sort: {
      by: "released",
      order: "asc",
      tieBreak: { by: "added_at", order: "desc" },
    },
  },
  {
    key: "released-desc:added_at-desc",
    sort: {
      by: "released",
      order: "desc",
      tieBreak: { by: "added_at", order: "desc" },
    },
  },
  {
    key: "runtime-asc:added_at-desc",
    sort: {
      by: "runtime",
      order: "asc",
      tieBreak: { by: "added_at", order: "desc" },
    },
  },
  {
    key: "runtime-desc:added_at-desc",
    sort: {
      by: "runtime",
      order: "desc",
      tieBreak: { by: "added_at", order: "desc" },
    },
  },
  { key: "added_at-asc", sort: { by: "added_at", order: "asc" } },
  { key: "added_at-desc", sort: { by: "added_at", order: "desc" } },
];

function isCanonicalTieBreak(sort: CatalogSort) {
  const tie = sort.tieBreak;
  return (
    !tie || tie.by === sort.by || (tie.by === "added_at" && tie.order === "asc")
  );
}

/**
 * Maps a `CatalogSort` (including its `tieBreak`) to a precomputed first-page
 * key when its exact order and tie-breaking are stored, or `null` when the
 * caller must fall back to sorting the full catalog.
 */
export function preparedSortKey(sort: CatalogSort) {
  let key: PreparedSortKey | null = null;
  if (sort.by === "random") {
    key = "random";
  } else if (sort.by === "added_at") {
    key = sort.order === "desc" ? "added_at-desc" : "added_at-asc";
  } else if (isCanonicalTieBreak(sort)) {
    key = `${sort.by}-${sort.order}`;
  } else if (
    (sort.by === "released" || sort.by === "runtime") &&
    sort.tieBreak?.by === "added_at" &&
    sort.tieBreak.order === "desc"
  ) {
    key = `${sort.by}-${sort.order}:added_at-desc`;
  }
  return key;
}

export interface PreparedSortedPagesPayload {
  version: typeof SORTED_PAGES_FORMAT_VERSION;
  generation: string;
  metas: SourceMeta[];
  pages: Record<TitleType, Record<string, number[]>>;
}

export interface ParsedSortedPages {
  generation: string;
  rawMetas: unknown[];
  validated: (SourceMeta | undefined)[];
  pages: Record<TitleType, Record<string, number[]>>;
}

const preparedPagesEnvelopeSchema = z.object({
  version: z.literal(SORTED_PAGES_FORMAT_VERSION),
  generation: z.guid(),
  metas: z.array(z.unknown()),
  pages: z.object({
    movie: z.record(
      z.string(),
      z.array(z.number().int().nonnegative()).max(CATALOG_PAGE_SIZE),
    ),
    series: z.record(
      z.string(),
      z.array(z.number().int().nonnegative()).max(CATALOG_PAGE_SIZE),
    ),
  }),
});

export interface BuildSortedPagesOptions {
  pageSize?: number;
  signal?: AbortSignal;
  shuffleSeed?: string;
}

/**
 * Builds one compact, deduplicated object containing the first page of every
 * prepared sort for both `movie` and `series`, computed from the full canonical
 * catalog using the same shuffle seed as pagination. Yields to the event
 * loop between sort blocks and returns `null` if aborted via `signal`.
 */
export async function buildSortedPages(
  metas: SourceMeta[],
  generation: string,
  {
    pageSize = CATALOG_PAGE_SIZE,
    signal,
    shuffleSeed = generation,
  }: BuildSortedPagesOptions = {},
) {
  if (signal?.aborted) return null;

  const poolIndex = new Map<string, number>();
  const pool: SourceMeta[] = [];
  const moviePages: Record<string, number[]> = {};
  const seriesPages: Record<string, number[]> = {};

  const register = (meta: SourceMeta) => {
    const key = `${meta.type}:${meta.id}`;
    let index = poolIndex.get(key);
    if (index === undefined) {
      index = pool.length;
      poolIndex.set(key, index);
      pool.push(toFilterableMeta(meta));
    }
    return index;
  };

  const collectFirstPages = (
    ordered: readonly SourceMeta[],
    reverse = false,
  ) => {
    const movies: number[] = [];
    const series: number[] = [];
    for (
      let i = 0;
      i < ordered.length &&
      (movies.length < pageSize || series.length < pageSize);
      i += 1
    ) {
      const meta = ordered[reverse ? ordered.length - 1 - i : i];
      if (meta.type === "movie") {
        if (movies.length < pageSize) movies.push(register(meta));
      } else if (series.length < pageSize) {
        series.push(register(meta));
      }
    }
    return { movies, series };
  };

  for (let i = 0; i < PREPARED_SORT_SPECS.length; i += 1) {
    if (i > 0 && i % SORT_BLOCK_SIZE === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return null;
    }
    const { key, sort } = PREPARED_SORT_SPECS[i];
    const collected =
      sort.by === "added_at" && !sort.tieBreak
        ? collectFirstPages(metas, sort.order === "desc")
        : collectFirstPages(sortCatalog(metas, sort, shuffleSeed));
    moviePages[key] = collected.movies;
    seriesPages[key] = collected.series;
  }

  return {
    version: SORTED_PAGES_FORMAT_VERSION,
    generation,
    metas: pool,
    pages: {
      movie: moviePages,
      series: seriesPages,
    },
  } satisfies PreparedSortedPagesPayload;
}

/** Converts an already-validated payload into an in-memory `ParsedSortedPages`. */
export function parsedFromPayload(payload: PreparedSortedPagesPayload) {
  return {
    generation: payload.generation,
    rawMetas: payload.metas,
    validated: [...payload.metas],
    pages: payload.pages,
  } satisfies ParsedSortedPages;
}

/** Validates the sorted-pages envelope without eagerly parsing every pooled meta. */
export function parseSortedPagesEnvelope(
  raw: unknown,
  expectedGeneration: string,
) {
  const parsed = preparedPagesEnvelopeSchema.safeParse(raw);
  if (!parsed.success || parsed.data.generation !== expectedGeneration) {
    return null;
  }
  return {
    generation: parsed.data.generation,
    rawMetas: parsed.data.metas,
    validated: Array.from<SourceMeta | undefined>({
      length: parsed.data.metas.length,
    }),
    pages: parsed.data.pages,
  } satisfies ParsedSortedPages;
}

/**
 * Extracts and lazily validates only the `<= CATALOG_PAGE_SIZE` metas needed
 * for the requested `(type, sortKey)`, caching each validated meta in `parsed`
 * for subsequent reads on the same instance.
 */
export function extractSortedPage(
  parsed: ParsedSortedPages,
  type: TitleType,
  sortKey: PreparedSortKey,
  parseMeta: (raw: unknown) => SourceMeta | null,
) {
  const indices = parsed.pages[type][sortKey];
  if (!indices) return null;
  const page: SourceMeta[] = [];
  for (const index of indices) {
    if (index < 0 || index >= parsed.rawMetas.length) return null;
    let meta = parsed.validated[index];
    if (meta === undefined) {
      const candidate = parseMeta(parsed.rawMetas[index]);
      if (!candidate) return null;
      parsed.validated[index] = candidate;
      meta = candidate;
    }
    if (meta.type !== type) return null;
    page.push(meta);
  }
  return page;
}
