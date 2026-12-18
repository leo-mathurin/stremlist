import { timeCatalogCall } from "./catalog-timing";
import type { SQL } from "bun";
import { supabase } from "./supabase";

const url = process.env.SUPABASE_SQL_URL?.trim();
export const postgres =
  url && typeof Bun !== "undefined"
    ? new Bun.SQL(url, {
        max: 5,
        prepare: false,
        idleTimeout: 20,
        connectionTimeout: 3,
      })
    : null;

async function runQuery<T>(query: SQL.Query<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("PostgreSQL query timed out"));
        void query.cancel();
      }, timeoutMs);
    });
    return await timeCatalogCall("supabase", () =>
      Promise.race([query, deadline]),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** A reservation or report may already have committed. Never replay it. */
export async function sqlRpc(query: SQL.Query<{ value: unknown }[]>) {
  try {
    const [row] = await runQuery(query, 2_000);
    return { data: row.value, error: null };
  } catch {
    return { data: null, error: new Error("PostgreSQL RPC failed") };
  }
}

const readTimeoutMs = { context: 250, gate: 250, titles: 350, bulk: 5_000 };
type ReadKind = keyof typeof readTimeoutMs;
const RETRY_AFTER_MS = 10_000;
const retryAt = new Map<ReadKind, number>();

export async function sqlRead<T>(query: SQL.Query<T>, kind: ReadKind) {
  if (Date.now() < (retryAt.get(kind) ?? 0)) return null;
  try {
    return await runQuery(query, readTimeoutMs[kind]);
  } catch (error) {
    if (Date.now() >= (retryAt.get(kind) ?? 0)) {
      const code =
        error instanceof Error && "code" in error ? error.code : "timeout";
      console.warn(`Retrying PostgreSQL ${kind} reads through PostgREST`, code);
      retryAt.set(kind, Date.now() + RETRY_AFTER_MS);
    }
    return null;
  }
}

export async function readStremioContext(key: string, etag?: string) {
  if (postgres) {
    const rows = await sqlRead(
      postgres<{ value: unknown }[]>`
      select public.stremio_account_context(${key}, ${etag ?? null}) as value
    `,
      "context",
    );
    if (rows) return { data: rows[0].value, error: null };
  }
  const result: { data: unknown; error: Error | null } = await supabase.rpc(
    "stremio_account_context",
    {
      p_key: key,
      ...(etag ? { p_etag: etag } : {}),
    },
  );
  return result;
}
