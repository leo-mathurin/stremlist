import type { LocalizedMetadataLanguage } from "@stremlist/shared/metadata-language";
import { z } from "zod";
import { supabase } from "../lib/supabase";

const SUPABASE_CHUNK = 200;
const WORKER_CHUNK = 500;
const WORKER_TIMEOUT_MS = 1_500;
const WORKER_PAUSE_MS = 60_000;

export type PosterLookupSource = "tmdb" | "tvdb";

const storedTranslationRowSchema = z.object({
  imdb_id: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  checked_at: z.string(),
});

const storedPosterRowSchema = z.object({
  imdb_id: z.string(),
  poster: z.string().nullable(),
  checked_at: z.string(),
});

const translationGetResponseSchema = z.object({
  rows: z.array(storedTranslationRowSchema),
});

const posterGetResponseSchema = z.object({
  rows: z.array(storedPosterRowSchema),
});

const putResponseSchema = z.object({
  rows_written: z.number(),
});

export type StoredTranslationRow = z.infer<typeof storedTranslationRowSchema>;
export type StoredPosterRow = z.infer<typeof storedPosterRowSchema>;

type WorkerLane = "read" | "write";

const workerPausedUntil: Record<WorkerLane, number> = { read: 0, write: 0 };

function workerConfig() {
  const url = process.env.TITLE_CACHE_URL?.trim();
  const token = process.env.TITLE_CACHE_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/$/, ""), token };
}

function isPaused(lane: WorkerLane) {
  return Date.now() < workerPausedUntil[lane];
}

function pauseWorker(lane: WorkerLane, reason: string) {
  if (!isPaused(lane)) {
    console.warn(
      `Title cache Worker unavailable, pausing Worker ${lane}s for 60s:`,
      reason,
    );
  }
  workerPausedUntil[lane] = Date.now() + WORKER_PAUSE_MS;
}

function shouldPause(status: number) {
  return status >= 500 || status === 401 || status === 403 || status === 429;
}

async function postWorker<T>(
  config: { url: string; token: string },
  lane: WorkerLane,
  path: string,
  payload: unknown,
  schema: z.ZodType<T>,
) {
  if (isPaused(lane)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, WORKER_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.url}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      const reason = `HTTP ${response.status} on ${path}`;
      if (shouldPause(response.status)) pauseWorker(lane, reason);
      else console.error("Title cache Worker refused a request:", reason);
      return null;
    }
    const body: unknown = await response.json();
    return schema.parse(body);
  } catch (error) {
    pauseWorker(lane, error instanceof Error ? error.message : String(error));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads cached translations from the Cloudflare title-cache Worker when
 * `TITLE_CACHE_URL` and `TITLE_CACHE_TOKEN` are set, or from Supabase
 * otherwise. Fails open on Worker errors and pauses Worker reads for 60 s.
 */
export async function readStoredTranslations(
  language: LocalizedMetadataLanguage,
  ids: string[],
) {
  const rows: StoredTranslationRow[] = [];
  if (ids.length === 0) return rows;

  const config = workerConfig();
  if (config) {
    for (let start = 0; start < ids.length; start += WORKER_CHUNK) {
      if (isPaused("read")) break;
      const response = await postWorker(
        config,
        "read",
        "/translations/get",
        { language, ids: ids.slice(start, start + WORKER_CHUNK) },
        translationGetResponseSchema,
      );
      if (!response) break;
      rows.push(...response.rows);
    }
    return rows;
  }

  for (let start = 0; start < ids.length; start += SUPABASE_CHUNK) {
    const { data, error } = await supabase
      .from("title_translations")
      .select("imdb_id, title, description, checked_at")
      .eq("language", language)
      .in("imdb_id", ids.slice(start, start + SUPABASE_CHUNK));
    if (error) {
      console.error("Failed to read the translation cache:", error.message);
      continue;
    }
    rows.push(...z.array(storedTranslationRowSchema).parse(data));
  }
  return rows;
}

/**
 * Writes cached translations to the Cloudflare title-cache Worker when enabled,
 * or to Supabase otherwise.
 */
export async function writeStoredTranslations(
  language: LocalizedMetadataLanguage,
  rows: StoredTranslationRow[],
) {
  if (rows.length === 0) return;

  const config = workerConfig();
  if (config) {
    for (let start = 0; start < rows.length; start += WORKER_CHUNK) {
      if (isPaused("write")) break;
      const response = await postWorker(
        config,
        "write",
        "/translations/put",
        { language, rows: rows.slice(start, start + WORKER_CHUNK) },
        putResponseSchema,
      );
      if (!response) break;
    }
    return;
  }

  const { error } = await supabase.from("title_translations").upsert(
    rows.map((row) => ({ ...row, language })),
    { onConflict: "language,imdb_id" },
  );
  if (error) {
    console.error("Failed to write the translation cache:", error.message);
  }
}

/**
 * Reads cached posters from the Cloudflare title-cache Worker when
 * `TITLE_CACHE_URL` and `TITLE_CACHE_TOKEN` are set, or from Supabase
 * otherwise. Fails open on Worker errors and pauses Worker reads for 60 s.
 */
export async function readStoredPosters(
  source: PosterLookupSource,
  ids: string[],
) {
  const rows: StoredPosterRow[] = [];
  if (ids.length === 0) return rows;

  const config = workerConfig();
  if (config) {
    for (let start = 0; start < ids.length; start += WORKER_CHUNK) {
      if (isPaused("read")) break;
      const response = await postWorker(
        config,
        "read",
        "/posters/get",
        { source, ids: ids.slice(start, start + WORKER_CHUNK) },
        posterGetResponseSchema,
      );
      if (!response) break;
      rows.push(...response.rows);
    }
    return rows;
  }

  for (let start = 0; start < ids.length; start += SUPABASE_CHUNK) {
    const { data, error } = await supabase
      .from("title_posters")
      .select("imdb_id, poster, checked_at")
      .eq("source", source)
      .in("imdb_id", ids.slice(start, start + SUPABASE_CHUNK));
    if (error) {
      console.error("Failed to read the poster cache:", error.message);
      continue;
    }
    rows.push(...z.array(storedPosterRowSchema).parse(data));
  }
  return rows;
}

/**
 * Writes cached posters to the Cloudflare title-cache Worker when enabled, or
 * to Supabase otherwise.
 */
export async function writeStoredPosters(
  source: PosterLookupSource,
  rows: StoredPosterRow[],
) {
  if (rows.length === 0) return;

  const config = workerConfig();
  if (config) {
    for (let start = 0; start < rows.length; start += WORKER_CHUNK) {
      if (isPaused("write")) break;
      const response = await postWorker(
        config,
        "write",
        "/posters/put",
        { source, rows: rows.slice(start, start + WORKER_CHUNK) },
        putResponseSchema,
      );
      if (!response) break;
    }
    return;
  }

  const { error } = await supabase.from("title_posters").upsert(
    rows.map((row) => ({ ...row, source })),
    { onConflict: "source,imdb_id" },
  );
  if (error) {
    console.error("Failed to write the poster cache:", error.message);
  }
}

/** For tests: clear any active pause on the title-cache Worker client. */
export function resetTitleCacheStore() {
  workerPausedUntil.read = 0;
  workerPausedUntil.write = 0;
}
