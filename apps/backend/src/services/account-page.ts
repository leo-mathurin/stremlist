import { supabase, supabaseError } from "../lib/supabase";
import { accessTo, accountKeyLookup, mapLists, visibleLists } from "./accounts";
import { KNOWN_CONNECTION_COLUMNS, toKnownConnections } from "./connections";
import { READ_QUEUE_COLUMNS } from "./read-queue";
import { publicationsNow } from "./sync-status";

const LEGACY_PAGE =
  `*, lists(*, list_sync_status(*), list_read_queue(${READ_QUEUE_COLUMNS}))` as const;
const PRIVATE_PAGE =
  `${LEGACY_PAGE}, connections(${KNOWN_CONNECTION_COLUMNS}), stremio_connections(email)` as const;

async function readPageRow(
  { via, column }: NonNullable<ReturnType<typeof accountKeyLookup>>,
  key: string,
) {
  const accounts = supabase.from("accounts");
  if (via === "private") {
    const { data, error, status } = await accounts
      .select(PRIVATE_PAGE)
      .eq(column, key)
      .order("position", { referencedTable: "lists", ascending: true })
      .order("created_at", { referencedTable: "lists", ascending: true })
      .maybeSingle();
    if (error) throw supabaseError(error, status);
    return data;
  }
  const { data, error, status } = await accounts
    .select(LEGACY_PAGE)
    .eq(column, key)
    .order("position", { referencedTable: "lists", ascending: true })
    .order("created_at", { referencedTable: "lists", ascending: true })
    .maybeSingle();
  if (error) throw supabaseError(error, status);
  return data && { ...data, connections: null, stremio_connections: null };
}

/**
 * The Account behind an Addon URL key, with all that the configure page shows
 * of it from the database, in one request. Null when `resolveAccountKey` finds
 * nothing. A failed read throws: an empty answer would show the member's
 * Connections as gone.
 */
export async function readAccountPage(key: string) {
  const lookup = accountKeyLookup(key);
  if (!lookup) return null;
  const publications = publicationsNow();
  const data = await readPageRow(lookup, key);
  const access = accessTo(data, lookup.via);
  if (!data || !access) return null;
  const lists = visibleLists(access, mapLists(data.lists));
  const shown = new Set(lists.map(({ id }) => id));
  const rows = data.lists.filter(({ id }) => shown.has(id));
  return {
    access,
    lists,
    known: data.connections
      ? toKnownConnections(data.id, data.connections)
      : undefined,
    stremio: data.stremio_connections,
    recorded: {
      statuses: rows.flatMap((row) => row.list_sync_status),
      queue: rows.flatMap((row) => row.list_read_queue),
      publications,
    },
  };
}
