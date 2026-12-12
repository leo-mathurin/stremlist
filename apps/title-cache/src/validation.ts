export const MAX_BATCH_SIZE = 500;
const IMDB_ID_PATTERN = /^tt\d+$/;
const MAX_LANGUAGE_LENGTH = 32;
const MAX_TEXT_LENGTH = 10_000;

export type PosterSource = "tmdb" | "tvdb";

export interface TranslationRowInput {
  imdb_id: string;
  title: string | null;
  description: string | null;
  checked_at: string;
}

export interface PosterRowInput {
  imdb_id: string;
  poster: string | null;
  checked_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLanguage(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LANGUAGE_LENGTH) return null;
  return trimmed;
}

function parseSource(value: unknown) {
  if (value === "tmdb") return "tmdb" as const;
  if (value === "tvdb") return "tvdb" as const;
  return null;
}

function parseImdbId(value: unknown) {
  if (typeof value !== "string" || !IMDB_ID_PATTERN.test(value)) return null;
  return value;
}

function parseNullableText(value: unknown) {
  if (value === null) return { ok: true as const, value: null };
  if (typeof value !== "string" || value.length > MAX_TEXT_LENGTH) {
    return { ok: false as const };
  }
  return { ok: true as const, value };
}

function parseTruncatedText(value: unknown) {
  if (value === null) return { ok: true as const, value: null };
  if (typeof value !== "string") return { ok: false as const };
  return { ok: true as const, value: value.slice(0, MAX_TEXT_LENGTH) };
}

function parseIsoTimestamp(value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function parseIdList(value: unknown) {
  if (!Array.isArray(value)) {
    return { ok: false as const, error: "ids must be an array" };
  }
  if (value.length > MAX_BATCH_SIZE) {
    return {
      ok: false as const,
      error: `ids exceeds maximum batch size of ${MAX_BATCH_SIZE}`,
    };
  }
  const unique = new Set<string>();
  for (const item of value) {
    const id = parseImdbId(item);
    if (!id) {
      return { ok: false as const, error: "ids must contain valid IMDb IDs" };
    }
    unique.add(id);
  }
  return { ok: true as const, ids: [...unique] };
}

export function parseTranslationsGet(body: unknown) {
  if (!isRecord(body)) {
    return { ok: false as const, error: "request body must be an object" };
  }
  const language = parseLanguage(body.language);
  if (!language) {
    return { ok: false as const, error: "language must be a non-empty string" };
  }
  const ids = parseIdList(body.ids);
  if (!ids.ok) return ids;
  return { ok: true as const, value: { language, ids: ids.ids } };
}

export function parseTranslationsPut(body: unknown) {
  if (!isRecord(body)) {
    return { ok: false as const, error: "request body must be an object" };
  }
  const language = parseLanguage(body.language);
  if (!language) {
    return { ok: false as const, error: "language must be a non-empty string" };
  }
  if (!Array.isArray(body.rows)) {
    return { ok: false as const, error: "rows must be an array" };
  }
  if (body.rows.length > MAX_BATCH_SIZE) {
    return {
      ok: false as const,
      error: `rows exceeds maximum batch size of ${MAX_BATCH_SIZE}`,
    };
  }
  const deduped = new Map<string, TranslationRowInput>();
  for (const raw of body.rows) {
    if (!isRecord(raw)) {
      return { ok: false as const, error: "each row must be an object" };
    }
    const imdbId = parseImdbId(raw.imdb_id);
    if (!imdbId) {
      return {
        ok: false as const,
        error: "row imdb_id must be a valid IMDb ID",
      };
    }
    const title = parseTruncatedText(raw.title);
    const description = parseTruncatedText(raw.description);
    if (!title.ok || !description.ok) {
      return {
        ok: false as const,
        error: "row title and description must be strings or null",
      };
    }
    const checkedAt = parseIsoTimestamp(raw.checked_at);
    if (!checkedAt) {
      return {
        ok: false as const,
        error: "row checked_at must be a valid ISO timestamp",
      };
    }
    const existing = deduped.get(imdbId);
    if (!existing || checkedAt >= existing.checked_at) {
      deduped.set(imdbId, {
        imdb_id: imdbId,
        title: title.value,
        description: description.value,
        checked_at: checkedAt,
      });
    }
  }
  return {
    ok: true as const,
    value: { language, rows: [...deduped.values()] },
  };
}

export function parsePostersGet(body: unknown) {
  if (!isRecord(body)) {
    return { ok: false as const, error: "request body must be an object" };
  }
  const source = parseSource(body.source);
  if (!source) {
    return { ok: false as const, error: "source must be 'tmdb' or 'tvdb'" };
  }
  const ids = parseIdList(body.ids);
  if (!ids.ok) return ids;
  return { ok: true as const, value: { source, ids: ids.ids } };
}

export function parsePostersPut(body: unknown) {
  if (!isRecord(body)) {
    return { ok: false as const, error: "request body must be an object" };
  }
  const source = parseSource(body.source);
  if (!source) {
    return { ok: false as const, error: "source must be 'tmdb' or 'tvdb'" };
  }
  if (!Array.isArray(body.rows)) {
    return { ok: false as const, error: "rows must be an array" };
  }
  if (body.rows.length > MAX_BATCH_SIZE) {
    return {
      ok: false as const,
      error: `rows exceeds maximum batch size of ${MAX_BATCH_SIZE}`,
    };
  }
  const deduped = new Map<string, PosterRowInput>();
  for (const raw of body.rows) {
    if (!isRecord(raw)) {
      return { ok: false as const, error: "each row must be an object" };
    }
    const imdbId = parseImdbId(raw.imdb_id);
    if (!imdbId) {
      return {
        ok: false as const,
        error: "row imdb_id must be a valid IMDb ID",
      };
    }
    const poster = parseNullableText(raw.poster);
    if (!poster.ok) {
      return {
        ok: false as const,
        error: "row poster must be a string or null",
      };
    }
    const checkedAt = parseIsoTimestamp(raw.checked_at);
    if (!checkedAt) {
      return {
        ok: false as const,
        error: "row checked_at must be a valid ISO timestamp",
      };
    }
    const existing = deduped.get(imdbId);
    if (!existing || checkedAt >= existing.checked_at) {
      deduped.set(imdbId, {
        imdb_id: imdbId,
        poster: poster.value,
        checked_at: checkedAt,
      });
    }
  }
  return { ok: true as const, value: { source, rows: [...deduped.values()] } };
}
