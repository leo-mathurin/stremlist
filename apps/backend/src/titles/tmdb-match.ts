import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import { z } from "zod";
import { LruCache } from "../lib/lru";
import { mapWithConcurrency } from "../lib/concurrency";
import type { ResolverStrategy, SourceEntry } from "../providers/types";
import { isTmdbConfigured, tmdbGet } from "./tmdb";

const CONCURRENCY = 6;
const CANDIDATES_PER_QUERY = 2;
const YEAR_TOLERANCE = 1;
const SERIES_EARLIER_YEARS = 10;
const RUNTIME_TOLERANCE_MINUTES = 10;

const tmdbSearchResultSchema = z.object({
  id: z.number(),
  title: z.string().optional(),
  original_title: z.string().optional(),
  name: z.string().optional(),
  original_name: z.string().optional(),
  release_date: z.string().optional(),
  first_air_date: z.string().optional(),
});
type TmdbSearchResult = z.infer<typeof tmdbSearchResultSchema>;

const tmdbSearchSchema = z.object({
  results: z.array(tmdbSearchResultSchema).optional(),
});

const tmdbPersonSchema = z.object({
  name: z.string(),
  original_name: z.string().optional(),
  job: z.string().optional(),
});

const tmdbMovieDetailsSchema = z.object({
  imdb_id: z.string().nullish(),
  runtime: z.number().nullish(),
  credits: z.object({ crew: z.array(tmdbPersonSchema).optional() }).optional(),
});

const tmdbTvDetailsSchema = z.object({
  episode_run_time: z.array(z.number()).optional(),
  last_episode_to_air: z.object({ runtime: z.number().nullish() }).nullish(),
  created_by: z.array(tmdbPersonSchema).optional(),
  external_ids: z.object({ imdb_id: z.string().nullish() }).optional(),
});

/** What TMDB knows about a candidate, reduced to what the match checks. */
interface Candidate {
  imdbId: string | null;
  people: string[];
  runtimes: number[];
}

function normalizeText(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function editDistance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function nameKeys(name: string) {
  const alias = /\(([^)]*)\)/.exec(name)?.[1];
  const forms = [name, name.replace(/\([^)]*\)/g, " "), alias ?? ""];
  const keys = new Set<string>();
  for (const form of forms) {
    const words = form
      .split(/[\s-]+/)
      .map(normalizeText)
      .filter(Boolean);
    if (words.length === 0) continue;
    keys.add(words.join(""));
    keys.add([...words].sort().join(""));
  }
  return [...keys];
}

/**
 * Whether two person names are the same person. Small spelling differences
 * are allowed for long names, because transliterations differ between
 * services ("Andreï Tarkovski" on SensCritique, "Andrei Tarkovsky" on TMDB).
 */
export function samePerson(a: string, b: string) {
  const left = nameKeys(a);
  const right = nameKeys(b);
  return left.some((x) =>
    right.some(
      (y) =>
        x === y ||
        (Math.min(x.length, y.length) >= 8 && editDistance(x, y) <= 2),
    ),
  );
}

function yearOf(date: string | undefined) {
  const year = Number(date?.slice(0, 4));
  return Number.isInteger(year) && year > 0 ? year : undefined;
}

function gapOf(entry: SourceEntry, result: TmdbSearchResult) {
  if (entry.year === undefined) return 0;
  const candidateYear = yearOf(result.release_date ?? result.first_air_date);
  if (candidateYear === undefined) return null;
  return candidateYear - entry.year;
}

function yearAllowed(type: "movie" | "series", gap: number | null) {
  if (gap === null) return false;
  const earliest = type === "series" ? -SERIES_EARLIER_YEARS : -YEAR_TOLERANCE;
  return gap >= earliest && gap <= YEAR_TOLERANCE;
}

async function loadCandidate(id: number, type: "movie" | "series") {
  if (type === "movie") {
    const movie = await tmdbGet(`/movie/${id}`, tmdbMovieDetailsSchema, {
      append_to_response: "credits",
    });
    if (!movie) return null;
    return {
      imdbId: movie.imdb_id ?? null,
      people: (movie.credits?.crew ?? [])
        .filter((person) => person.job === "Director")
        .flatMap((person) => [person.name, person.original_name ?? ""]),
      runtimes: movie.runtime ? [movie.runtime] : [],
    };
  }
  const show = await tmdbGet(`/tv/${id}`, tmdbTvDetailsSchema, {
    append_to_response: "external_ids",
  });
  if (!show) return null;
  const runtimes = [...(show.episode_run_time ?? [])];
  if (show.last_episode_to_air?.runtime) {
    runtimes.push(show.last_episode_to_air.runtime);
  }
  return {
    imdbId: show.external_ids?.imdb_id ?? null,
    people: (show.created_by ?? []).flatMap((person) => [
      person.name,
      person.original_name ?? "",
    ]),
    runtimes,
  };
}

/**
 * Decide whether a TMDB candidate is the entry's Title. The search already
 * agrees on the title and roughly on the year, so this asks for one more
 * independent fact. A known director (or series creator) that disagrees
 * rejects the candidate even when the runtime agrees: a wrong Title is worse
 * than an Unresolved entry, which the resolver retries later.
 */
export function candidateMatches(
  entry: SourceEntry,
  candidate: Pick<Candidate, "people" | "runtimes"> & {
    titles: string[];
    /** Candidate year minus entry year. */
    yearGap: number;
  },
) {
  const directors = entry.directors?.filter(Boolean) ?? [];
  const people = candidate.people.filter(Boolean);
  if (directors.length > 0 && people.length > 0) {
    return directors.some((director) =>
      people.some((person) => samePerson(director, person)),
    );
  }
  const runtime = entry.runtimeMinutes;
  const runtimeAgrees =
    !!runtime &&
    candidate.runtimes.some(
      (value) => Math.abs(value - runtime) <= RUNTIME_TOLERANCE_MINUTES,
    );
  const titles = new Set(
    [entry.title, entry.originalTitle]
      .filter((value): value is string => !!value)
      .map(normalizeText),
  );
  const titleAgrees = candidate.titles.some((title) =>
    titles.has(normalizeText(title)),
  );
  return (
    runtimeAgrees &&
    titleAgrees &&
    entry.year !== undefined &&
    Math.abs(candidate.yearGap) <= YEAR_TOLERANCE
  );
}

async function searchTmdb(
  type: "movie" | "series",
  query: string,
  year?: number,
) {
  const search = await tmdbGet(
    type === "movie" ? "/search/movie" : "/search/tv",
    tmdbSearchSchema,
    {
      query,
      language: "fr-FR",
      include_adult: "false",
      ...(year === undefined ? {} : { year: String(year) }),
    },
  );
  return search?.results ?? [];
}

/**
 * Find the IMDb ID of an entry that has only a title, a year and a few facts
 * (SensCritique products have no external ID). Returns null when no
 * candidate passes candidateMatches().
 */
export async function matchOnTmdb(entry: SourceEntry) {
  const type = entry.type;
  if (!type) return null;
  const queries = [
    ...new Set(
      [entry.originalTitle, entry.title].filter(
        (value): value is string => !!value?.trim(),
      ),
    ),
  ];
  const checked = new Set<number>();

  for (const query of queries) {
    let results = await searchTmdb(type, query);
    if (
      type === "movie" &&
      entry.year !== undefined &&
      !results.some((result) => yearAllowed(type, gapOf(entry, result)))
    ) {
      results = await searchTmdb(type, query, entry.year);
    }

    const candidates = results
      .map((result, rank) => ({ result, rank, gap: gapOf(entry, result) }))
      .filter(
        (item): item is typeof item & { gap: number } =>
          !checked.has(item.result.id) && yearAllowed(type, item.gap),
      )
      .sort((a, b) => Math.abs(a.gap) - Math.abs(b.gap) || a.rank - b.rank)
      .slice(0, CANDIDATES_PER_QUERY);

    for (const { result, gap } of candidates) {
      checked.add(result.id);
      const candidate = await loadCandidate(result.id, type);
      if (!candidate?.imdbId || !IMDB_TITLE_ID_PATTERN.test(candidate.imdbId))
        continue;
      const titles = [
        result.title,
        result.original_title,
        result.name,
        result.original_name,
      ].filter((value): value is string => !!value);
      if (candidateMatches(entry, { ...candidate, titles, yearGap: gap })) {
        return candidate.imdbId;
      }
    }
  }
  return null;
}

const recentSearches = new LruCache<number, Promise<string | null>>({
  maxEntries: 4000,
  ttlMs: 2 * 60_000,
});

function searchProduct(entry: SourceEntry) {
  const id = entry.externalIds?.senscritique;
  if (id === undefined) return matchOnTmdb(entry);
  const recent = recentSearches.get(id);
  if (recent) return recent;
  const pending = matchOnTmdb(entry);
  recentSearches.set(id, pending);
  void pending.then(
    () => {
      if (recentSearches.get(id) === pending) recentSearches.delete(id);
    },
    (error: unknown) => {
      console.warn(
        "TMDB search failed:",
        error instanceof Error ? error.message : error,
      );
    },
  );
  return pending;
}

/**
 * Resolver strategy for entries without any external ID: a TMDB title search
 * checked against the director or the runtime. Use it last, after the exact
 * strategies.
 */
export const tmdbSearchMatchStrategy: ResolverStrategy = {
  name: "tmdb-search-match",
  async resolve(entries) {
    const found = new Map<number, string | null>();
    if (!isTmdbConfigured()) return found;
    await mapWithConcurrency(entries, CONCURRENCY, async (entry, index) => {
      try {
        const imdbId = await searchProduct(entry);
        if (imdbId) found.set(index, imdbId);
      } catch {
        found.set(index, null);
      }
    });
    return found;
  },
};
