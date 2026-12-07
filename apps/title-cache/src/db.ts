import type {
  PosterRowInput,
  PosterSource,
  TranslationRowInput,
} from "./validation";

export interface StoredTranslationRow {
  imdb_id: string;
  title: string | null;
  description: string | null;
  checked_at: string;
}

export interface StoredPosterRow {
  imdb_id: string;
  poster: string | null;
  checked_at: string;
}

const GET_TRANSLATIONS_SQL = `
SELECT t.imdb_id, t.title, t.description, t.checked_at
FROM json_each(?2) AS ids
CROSS JOIN title_translations AS t
  ON t.language = ?1 AND t.imdb_id = ids.value
`;

const PUT_TRANSLATIONS_SQL = `
INSERT INTO title_translations (language, imdb_id, title, description, checked_at)
SELECT
  ?1,
  json_extract(value, '$.imdb_id'),
  json_extract(value, '$.title'),
  json_extract(value, '$.description'),
  json_extract(value, '$.checked_at')
FROM json_each(?2)
WHERE true
ON CONFLICT (language, imdb_id) DO UPDATE SET
  title = excluded.title,
  description = excluded.description,
  checked_at = excluded.checked_at
WHERE title_translations.title IS NOT excluded.title
   OR title_translations.description IS NOT excluded.description
   OR excluded.checked_at > title_translations.checked_at
`;

const GET_POSTERS_SQL = `
SELECT p.imdb_id, p.poster, p.checked_at
FROM json_each(?2) AS ids
CROSS JOIN title_posters AS p
  ON p.source = ?1 AND p.imdb_id = ids.value
`;

const PUT_POSTERS_SQL = `
INSERT INTO title_posters (source, imdb_id, poster, checked_at)
SELECT
  ?1,
  json_extract(value, '$.imdb_id'),
  json_extract(value, '$.poster'),
  json_extract(value, '$.checked_at')
FROM json_each(?2)
WHERE true
ON CONFLICT (source, imdb_id) DO UPDATE SET
  poster = excluded.poster,
  checked_at = excluded.checked_at
WHERE title_posters.poster IS NOT excluded.poster
   OR excluded.checked_at > title_posters.checked_at
`;

export async function getTranslations(
  db: D1Database,
  language: string,
  ids: string[],
) {
  if (ids.length === 0) {
    return { rows: [] as StoredTranslationRow[], rowsRead: 0 };
  }
  const result = await db
    .prepare(GET_TRANSLATIONS_SQL)
    .bind(language, JSON.stringify(ids))
    .all<StoredTranslationRow>();
  return {
    rows: result.results,
    rowsRead: result.meta.rows_read,
  };
}

export async function putTranslations(
  db: D1Database,
  language: string,
  rows: TranslationRowInput[],
) {
  if (rows.length === 0) {
    return { rowsWritten: 0, changes: 0 };
  }
  const result = await db
    .prepare(PUT_TRANSLATIONS_SQL)
    .bind(language, JSON.stringify(rows))
    .run();
  return {
    rowsWritten: result.meta.rows_written,
    changes: result.meta.changes,
  };
}

export async function getPosters(
  db: D1Database,
  source: PosterSource,
  ids: string[],
) {
  if (ids.length === 0) {
    return { rows: [] as StoredPosterRow[], rowsRead: 0 };
  }
  const result = await db
    .prepare(GET_POSTERS_SQL)
    .bind(source, JSON.stringify(ids))
    .all<StoredPosterRow>();
  return {
    rows: result.results,
    rowsRead: result.meta.rows_read,
  };
}

export async function putPosters(
  db: D1Database,
  source: PosterSource,
  rows: PosterRowInput[],
) {
  if (rows.length === 0) {
    return { rowsWritten: 0, changes: 0 };
  }
  const result = await db
    .prepare(PUT_POSTERS_SQL)
    .bind(source, JSON.stringify(rows))
    .run();
  return {
    rowsWritten: result.meta.rows_written,
    changes: result.meta.changes,
  };
}
