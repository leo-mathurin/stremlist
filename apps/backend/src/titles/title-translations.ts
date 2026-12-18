import type { TitleType } from "@stremlist/shared/constants";
import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import type { LocalizedMetadataLanguage } from "@stremlist/shared/metadata-language";
import { z } from "zod";
import { scheduleBackgroundTask } from "../lib/background";
import { limitConcurrency, mapWithConcurrency } from "../lib/concurrency";
import { LruCache } from "../lib/lru";
import { supabase } from "../lib/supabase";
import {
  currentReadPriority,
  withReadPriority,
} from "../providers/read-priority";
import { isTmdbThrottle, tmdbLimiter } from "./tmdb-limiter";
import {
  findTmdbTranslation,
  isTmdbConfigured,
  isTmdbPosterPath,
} from "./tmdb";

const FOUND_TTL_MS = 30 * 24 * 60 * 60_000;
const STALE_TTL_MS = 2 * FOUND_TTL_MS;
const MISSING_TTL_MS = 7 * 24 * 60 * 60_000;
const MEMORY_TTL_MS = 6 * 60 * 60_000;
const FAILURE_PAUSE_MS = 60_000;
const LOOKUP_BATCH_SIZE = 100;
const CONCURRENCY = 6;
const DB_CHUNK = 200;
const SEARCH_READ_CONCURRENCY = 4;
const withSearchReadSlot = limitConcurrency(16);

export interface TranslatableTitle {
  id: string;
  type: TitleType;
}

export interface TitleTranslation {
  title: string | null;
  description: string | null;
  /** Older stored translations may have no poster lookup result. */
  posterPath?: string | null;
}

const memory = new LruCache<string, TitleTranslation>({
  maxEntries: 40_000,
  ttlMs: MEMORY_TTL_MS,
});
const searchNames = new LruCache<string, string | null>({
  maxEntries: 40_000,
  ttlMs: MEMORY_TTL_MS,
});
let pausedUntil = 0;
const inFlight = new Map<string, () => Promise<TitleTranslation | null>>();

const memoryKey = (language: LocalizedMetadataLanguage, id: string) =>
  `${language}:${id}`;

const hasTranslation = (entry: TitleTranslation) =>
  entry.title !== null || entry.description !== null || !!entry.posterPath;

const storedRowSchema = z.object({
  imdb_id: z.string(),
  title: z.string().nullable(),
  description: z.string().nullish(),
  poster_path: z.string().nullish(),
  checked_at: z.string(),
});

async function readStored(
  language: LocalizedMetadataLanguage,
  ids: string[],
  resolved: Map<string, TitleTranslation>,
  stale: Set<string>,
  namesOnly: boolean,
) {
  const readBatch = async (batch: string[]) => {
    const { data, error } = await supabase
      .from("title_translations")
      .select(
        namesOnly
          ? "imdb_id,title,checked_at"
          : "imdb_id,title,description,poster_path,checked_at",
      )
      .eq("language", language)
      .in("imdb_id", batch);
    if (error) {
      console.error("Failed to read the translation cache:", error.message);
      return;
    }
    for (const row of z.array(storedRowSchema).parse(data)) {
      const posterPath =
        row.poster_path && isTmdbPosterPath(row.poster_path)
          ? row.poster_path
          : undefined;
      const entry: TitleTranslation = {
        title: row.title?.trim() || null,
        description: row.description?.trim() || null,
        posterPath,
      };
      const age = Date.now() - Date.parse(row.checked_at);
      const ttl = hasTranslation(entry) ? FOUND_TTL_MS : MISSING_TTL_MS;
      if (age >= 0 && age < ttl) {
        const key = memoryKey(language, row.imdb_id);
        if (namesOnly) searchNames.set(key, entry.title);
        else {
          searchNames.delete(key);
          memory.set(key, entry);
        }
        resolved.set(row.imdb_id, entry);
      } else if (
        hasTranslation(entry) &&
        age >= FOUND_TTL_MS &&
        age < STALE_TTL_MS
      ) {
        stale.add(row.imdb_id);
        resolved.set(row.imdb_id, entry);
      }
    }
  };
  if (ids.length <= DB_CHUNK) {
    await readBatch(ids);
  } else {
    const batches = Array.from(
      { length: Math.ceil(ids.length / DB_CHUNK) },
      (_, i) => ids.slice(i * DB_CHUNK, (i + 1) * DB_CHUNK),
    );
    const concurrency =
      currentReadPriority() === "background" ? 1 : SEARCH_READ_CONCURRENCY;
    await mapWithConcurrency(batches, concurrency, (batch) =>
      withSearchReadSlot(() => readBatch(batch)),
    );
  }
}

async function lookUpAll(
  language: LocalizedMetadataLanguage,
  titles: TranslatableTitle[],
  resolved: Map<string, TitleTranslation>,
) {
  if (titles.length === 0 || Date.now() < pausedUntil) return;
  let throttled = false;
  const answered: {
    imdb_id: string;
    title: string | null;
    description: string | null;
    poster_path: string | null;
  }[] = [];
  const shared: Promise<void>[] = [];
  const fresh: TranslatableTitle[] = [];
  for (const title of titles) {
    const key = memoryKey(language, title.id);
    const cached = memory.get(key);
    if (cached) {
      resolved.set(title.id, cached);
      continue;
    }
    const active = inFlight.get(key);
    if (active) {
      shared.push(
        active().then((entry) => {
          if (entry) resolved.set(title.id, entry);
        }),
      );
    } else {
      fresh.push(title);
    }
  }
  await mapWithConcurrency(fresh, CONCURRENCY, async (title) => {
    const key = memoryKey(language, title.id);
    const cached = memory.get(key);
    if (cached) {
      resolved.set(title.id, cached);
      return;
    }
    if (throttled || Date.now() < pausedUntil) return;
    const active = inFlight.get(key);
    if (active) {
      shared.push(
        active().then((entry) => {
          if (entry) resolved.set(title.id, entry);
        }),
      );
      return;
    }
    const lookup = tmdbLimiter.share(async () => {
      try {
        const entry = await findTmdbTranslation(title, language);
        searchNames.delete(key);
        memory.set(key, entry, {
          ttlMs: Math.min(
            MEMORY_TTL_MS,
            hasTranslation(entry) ? FOUND_TTL_MS : MISSING_TTL_MS,
          ),
        });
        resolved.set(title.id, entry);
        answered.push({
          imdb_id: title.id,
          title: entry.title,
          description: entry.description,
          poster_path: entry.posterPath ?? null,
        });
        return entry;
      } catch (error) {
        if (isTmdbThrottle(error)) {
          throttled = true;
          return null;
        }
        if (Date.now() >= pausedUntil) {
          console.warn(
            `TMDB ${language} translation lookup failed, keeping English metadata for now:`,
            error instanceof Error ? error.message : error,
          );
        }
        pausedUntil = Date.now() + FAILURE_PAUSE_MS;
        return null;
      }
    });
    inFlight.set(key, lookup);
    try {
      await lookup();
    } finally {
      if (inFlight.get(key) === lookup) inFlight.delete(key);
    }
  });
  if (answered.length > 0) {
    const checkedAt = new Date().toISOString();
    const { error } = await supabase.from("title_translations").upsert(
      answered.map((row) => ({ ...row, language, checked_at: checkedAt })),
      { onConflict: "language,imdb_id" },
    );
    if (error) {
      console.error("Failed to write the translation cache:", error.message);
    }
  }
  if (shared.length > 0) await Promise.all(shared);
  return !throttled;
}

/**
 * The TMDB localized title and plot summary in `language` for each Title that
 * has one. Translations in memory answer at once. Stored and new lookups get
 * a shared budget. The same lookup also returns the localized poster.
 * A save prepares all missing titles. Search fills at most two batches.
 * A preview only fills a bounded number of misses, without renewing stale entries.
 * Slow lookups continue in the background. Missing translations keep English.
 */
export async function findTranslations(
  language: LocalizedMetadataLanguage,
  titles: TranslatableTitle[],
  {
    budgetMs,
    search = false,
    previewLimit,
  }: { budgetMs: number; search?: boolean; previewLimit?: number },
) {
  const unique = new Map<string, TranslatableTitle>();
  for (const title of titles) {
    if (IMDB_TITLE_ID_PATTERN.test(title.id) && !unique.has(title.id)) {
      unique.set(title.id, title);
    }
  }
  if (unique.size === 0 || !isTmdbConfigured()) {
    return new Map<string, TitleTranslation>();
  }

  const namesOnly = search && unique.size > DB_CHUNK;
  const resolved = new Map<string, TitleTranslation>();
  const unknown: TranslatableTitle[] = [];
  for (const title of unique.values()) {
    const key = memoryKey(language, title.id);
    const cached = memory.get(key);
    if (cached) {
      resolved.set(title.id, cached);
      continue;
    }
    const name = namesOnly ? searchNames.get(key) : undefined;
    if (name === undefined) unknown.push(title);
    else
      resolved.set(title.id, {
        title: name,
        description: null,
        posterPath: null,
      });
  }
  if (unknown.length > 0) {
    await tmdbLimiter.withinBudget(budgetMs, async () => {
      try {
        const stale = new Set<string>();
        await readStored(
          language,
          unknown.map(({ id }) => id),
          resolved,
          stale,
          namesOnly,
        );
        if (Date.now() < pausedUntil) return;
        const missing = unknown.filter(({ id }) => !resolved.has(id));
        const first = missing.slice(0, previewLimit ?? LOOKUP_BATCH_SIZE);
        if (first.length && !(await lookUpAll(language, first, resolved)))
          return;
        if (previewLimit !== undefined) return;
        const remaining = missing.slice(LOOKUP_BATCH_SIZE);
        const renew = unknown.filter(({ id }) => stale.has(id));
        const extra = remaining.concat(renew);
        if (!extra.length) return;
        const refresh = () =>
          withReadPriority("background", async () => {
            for (let i = 0; i < extra.length; i += LOOKUP_BATCH_SIZE) {
              const batch = extra.slice(i, i + LOOKUP_BATCH_SIZE);
              const ok = await lookUpAll(language, batch, resolved);
              if (!ok || Number.isFinite(budgetMs)) break;
            }
          });
        if (remaining.length || !Number.isFinite(budgetMs)) await refresh();
        else scheduleBackgroundTask(refresh);
      } catch (error) {
        console.error(
          `TMDB ${language} translation lookup failed:`,
          error instanceof Error ? error.message : error,
        );
      }
    });
  }

  const found = new Map<string, TitleTranslation>();
  for (const [id, entry] of resolved) {
    if (hasTranslation(entry)) found.set(id, entry);
  }
  return found;
}

/** For tests: forget the in-memory translation cache and any failure pause. */
export function resetTranslationMemory() {
  memory.clear();
  searchNames.clear();
  inFlight.clear();
  pausedUntil = 0;
}
