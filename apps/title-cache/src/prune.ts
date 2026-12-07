export const FOUND_TTL_MS = 30 * 24 * 60 * 60_000;
export const MISSING_TTL_MS = 7 * 24 * 60 * 60_000;

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MAX_BATCHES = 10;

const PRUNE_TRANSLATIONS_SQL = `
DELETE FROM title_translations
WHERE (language, imdb_id) IN (
  SELECT language, imdb_id
  FROM title_translations
  WHERE ((title IS NOT NULL OR description IS NOT NULL) AND checked_at < ?1)
     OR (title IS NULL AND description IS NULL AND checked_at < ?2)
  LIMIT ?3
)
`;

const PRUNE_POSTERS_SQL = `
DELETE FROM title_posters
WHERE (source, imdb_id) IN (
  SELECT source, imdb_id
  FROM title_posters
  WHERE (poster IS NOT NULL AND checked_at < ?1)
     OR (poster IS NULL AND checked_at < ?2)
  LIMIT ?3
)
`;

async function pruneTable(
  db: D1Database,
  sql: string,
  foundCutoff: string,
  missingCutoff: string,
  batchSize: number,
  maxBatches: number,
) {
  let deleted = 0;
  let rowsWritten = 0;
  let batches = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await db
      .prepare(sql)
      .bind(foundCutoff, missingCutoff, batchSize)
      .run();
    batches += 1;
    deleted += result.meta.changes;
    rowsWritten += result.meta.rows_written;
    if (result.meta.changes < batchSize) break;
  }
  return { deleted, rowsWritten, batches };
}

/**
 * Deletes rows older than the backend TTLs (30 days for found rows, 7 days for
 * missing rows) in bounded batches so Cron runs stay within Worker CPU and D1
 * daily write limits.
 */
export async function pruneExpired(
  db: D1Database,
  options: { nowMs?: number; batchSize?: number; maxBatches?: number } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
  const foundCutoff = new Date(nowMs - FOUND_TTL_MS).toISOString();
  const missingCutoff = new Date(nowMs - MISSING_TTL_MS).toISOString();

  const translations = await pruneTable(
    db,
    PRUNE_TRANSLATIONS_SQL,
    foundCutoff,
    missingCutoff,
    batchSize,
    maxBatches,
  );
  const posters = await pruneTable(
    db,
    PRUNE_POSTERS_SQL,
    foundCutoff,
    missingCutoff,
    batchSize,
    maxBatches,
  );
  return {
    translationsDeleted: translations.deleted,
    postersDeleted: posters.deleted,
    rowsWritten: translations.rowsWritten + posters.rowsWritten,
    batches: translations.batches + posters.batches,
  };
}
