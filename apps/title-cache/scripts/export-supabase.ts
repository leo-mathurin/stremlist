import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FOUND_TTL_MS, MISSING_TTL_MS } from "../src/prune";

const utf8Encoder = new TextEncoder();
const utf8Bytes = (value: string) => utf8Encoder.encode(value).byteLength;

const DEFAULT_MAX_WRITES_PER_DAY = 50_000;
const DEFAULT_ROWS_PER_STATEMENT = 200;
const MAX_STATEMENT_BYTES = 80_000;
const PAGE_SIZE = 1_000;

export interface SupabaseTranslationRow {
  language: string;
  imdb_id: string;
  title: string | null;
  description: string | null;
  checked_at: string;
}

export interface SupabasePosterRow {
  source: string;
  imdb_id: string;
  poster: string | null;
  checked_at: string;
}

export interface ExportFile {
  filename: string;
  rowCount: number;
  sql: string;
}

export function sqlLiteral(value: string | null) {
  if (value === null) return "NULL";
  const cleaned = value.replaceAll("\u0000", "");
  return `'${cleaned.replaceAll("'", "''")}'`;
}

function normalizeCheckedAt(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid checked_at timestamp: ${value}`);
  }
  return new Date(ms).toISOString();
}

function isFreshTranslation(row: SupabaseTranslationRow, nowMs: number) {
  const age = nowMs - Date.parse(row.checked_at);
  const found =
    (row.title?.trim() ?? "").length > 0 ||
    (row.description?.trim() ?? "").length > 0;
  return age >= 0 && age < (found ? FOUND_TTL_MS : MISSING_TTL_MS);
}

function isFreshPoster(row: SupabasePosterRow, nowMs: number) {
  const age = nowMs - Date.parse(row.checked_at);
  const found = (row.poster?.trim() ?? "").length > 0;
  return age >= 0 && age < (found ? FOUND_TTL_MS : MISSING_TTL_MS);
}

function buildStatements(
  prefix: string,
  suffix: string,
  tuples: string[],
  rowsPerStatement: number,
) {
  const statements: string[] = [];
  const baseBytes = utf8Bytes(prefix) + utf8Bytes(suffix);
  let batch: string[] = [];
  let bytes = baseBytes;

  const flush = () => {
    if (batch.length === 0) return;
    statements.push(`${prefix}\n${batch.join(",\n")}\n${suffix}`);
    batch = [];
    bytes = baseBytes;
  };

  for (const tuple of tuples) {
    const tupleBytes = utf8Bytes(tuple) + 2;
    if (
      batch.length >= rowsPerStatement ||
      (batch.length > 0 && bytes + tupleBytes > MAX_STATEMENT_BYTES)
    ) {
      flush();
    }
    batch.push(tuple);
    bytes += tupleBytes;
  }
  flush();
  return statements;
}

function translationTuple(row: SupabaseTranslationRow) {
  return `(${sqlLiteral(row.language)}, ${sqlLiteral(row.imdb_id)}, ${sqlLiteral(row.title)}, ${sqlLiteral(row.description)}, ${sqlLiteral(normalizeCheckedAt(row.checked_at))})`;
}

function posterTuple(row: SupabasePosterRow) {
  return `(${sqlLiteral(row.source)}, ${sqlLiteral(row.imdb_id)}, ${sqlLiteral(row.poster)}, ${sqlLiteral(normalizeCheckedAt(row.checked_at))})`;
}

const TRANSLATION_PREFIX =
  "INSERT INTO title_translations (language, imdb_id, title, description, checked_at) VALUES";
const TRANSLATION_SUFFIX = `ON CONFLICT (language, imdb_id) DO UPDATE SET
  title = excluded.title,
  description = excluded.description,
  checked_at = excluded.checked_at
WHERE title_translations.title IS NOT excluded.title
   OR title_translations.description IS NOT excluded.description
   OR excluded.checked_at > title_translations.checked_at;`;

const POSTER_PREFIX =
  "INSERT INTO title_posters (source, imdb_id, poster, checked_at) VALUES";
const POSTER_SUFFIX = `ON CONFLICT (source, imdb_id) DO UPDATE SET
  poster = excluded.poster,
  checked_at = excluded.checked_at
WHERE title_posters.poster IS NOT excluded.poster
   OR excluded.checked_at > title_posters.checked_at;`;

/**
 * Formats translations and posters into daily SQL chunks that each stay within
 * `maxWritesPerDay` rows and D1's 100 KB per-statement SQL limit.
 */
export function buildBackfillFiles(
  translations: SupabaseTranslationRow[],
  posters: SupabasePosterRow[],
  options: {
    nowMs?: number;
    includeExpired?: boolean;
    maxWritesPerDay?: number;
    rowsPerStatement?: number;
  } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const includeExpired = options.includeExpired ?? false;
  const maxWritesPerDay = options.maxWritesPerDay ?? DEFAULT_MAX_WRITES_PER_DAY;
  const rowsPerStatement =
    options.rowsPerStatement ?? DEFAULT_ROWS_PER_STATEMENT;

  if (maxWritesPerDay < 1) {
    throw new Error("maxWritesPerDay must be at least 1");
  }

  const freshTranslations = includeExpired
    ? translations
    : translations.filter((row) => isFreshTranslation(row, nowMs));
  const freshPosters = includeExpired
    ? posters
    : posters.filter((row) => isFreshPoster(row, nowMs));

  const files: ExportFile[] = [];
  let day = 1;
  let dayStatements: string[] = [];
  let dayRows = 0;

  const finishDay = () => {
    if (dayRows === 0) return;
    files.push({
      filename: `day-${String(day).padStart(2, "0")}.sql`,
      rowCount: dayRows,
      sql: `${dayStatements.join("\n\n")}\n`,
    });
    day += 1;
    dayStatements = [];
    dayRows = 0;
  };

  const appendRows = (prefix: string, suffix: string, tuples: string[]) => {
    let cursor = 0;
    while (cursor < tuples.length) {
      const remaining = maxWritesPerDay - dayRows;
      if (remaining <= 0) {
        finishDay();
        continue;
      }
      const slice = tuples.slice(cursor, cursor + remaining);
      dayStatements.push(
        ...buildStatements(prefix, suffix, slice, rowsPerStatement),
      );
      dayRows += slice.length;
      cursor += slice.length;
      if (dayRows >= maxWritesPerDay) finishDay();
    }
  };

  appendRows(
    TRANSLATION_PREFIX,
    TRANSLATION_SUFFIX,
    freshTranslations.map(translationTuple),
  );
  appendRows(POSTER_PREFIX, POSTER_SUFFIX, freshPosters.map(posterTuple));
  finishDay();

  return {
    files,
    exportedTranslations: freshTranslations.length,
    exportedPosters: freshPosters.length,
    skippedTranslations: translations.length - freshTranslations.length,
    skippedPosters: posters.length - freshPosters.length,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTranslationRow(raw: unknown) {
  if (
    !isRecord(raw) ||
    typeof raw.language !== "string" ||
    typeof raw.imdb_id !== "string" ||
    (raw.title !== null && typeof raw.title !== "string") ||
    (raw.description !== null && typeof raw.description !== "string") ||
    typeof raw.checked_at !== "string"
  ) {
    throw new Error("Unexpected title_translations row shape from Supabase");
  }
  return {
    language: raw.language,
    imdb_id: raw.imdb_id,
    title: raw.title,
    description: raw.description,
    checked_at: raw.checked_at,
  } satisfies SupabaseTranslationRow;
}

function parsePosterRow(raw: unknown) {
  if (
    !isRecord(raw) ||
    typeof raw.source !== "string" ||
    typeof raw.imdb_id !== "string" ||
    (raw.poster !== null && typeof raw.poster !== "string") ||
    typeof raw.checked_at !== "string"
  ) {
    throw new Error("Unexpected title_posters row shape from Supabase");
  }
  return {
    source: raw.source,
    imdb_id: raw.imdb_id,
    poster: raw.poster,
    checked_at: raw.checked_at,
  } satisfies SupabasePosterRow;
}

async function fetchTable<T>(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  select: string,
  order: string,
  parseRow: (raw: unknown) => T,
) {
  const rows: T[] = [];
  let offset = 0;
  for (;;) {
    const url = new URL(`${supabaseUrl.replace(/\/$/, "")}/rest/v1/${table}`);
    url.searchParams.set("select", select);
    url.searchParams.set("order", order);
    url.searchParams.set("limit", String(PAGE_SIZE));
    url.searchParams.set("offset", String(offset));

    const response = await fetch(url, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) {
      throw new Error(
        `Supabase GET ${table} failed (${response.status}): ${await response.text()}`,
      );
    }
    const page: unknown = await response.json();
    if (!Array.isArray(page)) {
      throw new Error(`Unexpected response for ${table}: expected array`);
    }
    for (const item of page) {
      rows.push(parseRow(item));
    }
    if (page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return rows;
}

function parseCliArgs(argv: string[]) {
  let outDir = "backfill";
  let maxWritesPerDay = DEFAULT_MAX_WRITES_PER_DAY;
  let rowsPerStatement = DEFAULT_ROWS_PER_STATEMENT;
  let includeExpired = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--out" && argv[index + 1]) {
      outDir = argv[index + 1];
      index += 1;
    } else if (arg === "--max-writes-per-day" && argv[index + 1]) {
      maxWritesPerDay = Number(argv[index + 1]);
      index += 1;
    } else if (arg === "--rows-per-statement" && argv[index + 1]) {
      rowsPerStatement = Number(argv[index + 1]);
      index += 1;
    } else if (arg === "--include-expired") {
      includeExpired = true;
    }
  }
  return { outDir, maxWritesPerDay, rowsPerStatement, includeExpired };
}

async function main() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY before running export-supabase.ts",
    );
  }
  const options = parseCliArgs(process.argv.slice(2));

  const translations = await fetchTable(
    supabaseUrl,
    serviceRoleKey,
    "title_translations",
    "language,imdb_id,title,description,checked_at",
    "language.asc,imdb_id.asc",
    parseTranslationRow,
  );
  const posters = await fetchTable(
    supabaseUrl,
    serviceRoleKey,
    "title_posters",
    "source,imdb_id,poster,checked_at",
    "source.asc,imdb_id.asc",
    parsePosterRow,
  );

  const result = buildBackfillFiles(translations, posters, options);
  mkdirSync(options.outDir, { recursive: true });
  for (const file of result.files) {
    const target = join(options.outDir, file.filename);
    writeFileSync(target, file.sql, "utf8");
    console.log(
      `Wrote ${target} (${file.rowCount} rows) -> bun run --cwd apps/title-cache wrangler d1 execute stremlist-titles --remote --file=${target}`,
    );
  }
  console.log(
    `Exported ${result.exportedTranslations} translations (skipped ${result.skippedTranslations} expired) and ${result.exportedPosters} posters (skipped ${result.skippedPosters} expired) into ${result.files.length} file(s).`,
  );
}

if (import.meta.main) {
  await main();
}
