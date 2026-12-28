import type { Database } from "@stremlist/shared/database";
import type { ListSource } from "@stremlist/shared/list-merge";
import type { ProviderId, SourceId } from "@stremlist/shared/providers";
import { sourceRequiresConnection } from "@stremlist/shared/providers";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import { SOURCE_PROBLEM_REASONS } from "@stremlist/shared/source-problems";
import type { ConfigList } from "@stremlist/shared/stremio.types";
import type { ListSyncStatus } from "@stremlist/shared/sync-status";
import { supabase } from "../lib/supabase";
import type { ConnectionAccess } from "../providers/types";
import { noteCatalogFetch, recentlyFetched } from "./accounts";
import type { KnownAuthorizations } from "./connection-identity";
import { getCachedListInfo } from "./list-cache";
import { sourceCaches } from "./merged-lists";

/** How one refresh of a List ended. */
export type RefreshOutcome =
  | { kind: "saved"; titleCount: number }
  | { kind: "unsaved" }
  | { kind: "failed"; problem: SourceProblemReason };

type StatusRow = Database["public"]["Tables"]["list_sync_status"]["Row"];

/**
 * Remember how a refresh of a List's Source list ended, for the configure
 * page, and what it tells about the Connection it read through: a refused
 * read marks it for renewal, a working read of a private Source list clears
 * that mark (a public Source list may have been read without the
 * Connection). Never throws: a status that could not be written must not
 * fail the Catalog.
 */
export async function recordRefreshOutcome(
  source: SourceId & { listId: string },
  outcome: RefreshOutcome,
  connection: ConnectionAccess | null,
  catalog?: { accountId: string; fetchedAt: Date },
) {
  const problem = outcome.kind === "failed" ? outcome.problem : null;
  const writes: PromiseLike<void>[] = [];
  if (connection && problem === "needs_connection") {
    writes.push(connection.reportRefused());
  }
  if (
    connection &&
    outcome.kind !== "failed" &&
    sourceRequiresConnection(source.provider, source.sourceRef)
  ) {
    writes.push(connection.reportWorking());
  }
  if (outcome.kind !== "unsaved") {
    writes.push(recordStatus(source, outcome, catalog));
  }
  for (const result of await Promise.allSettled(writes)) {
    if (result.status === "rejected") {
      console.error(
        `Failed to record the refresh of list ${source.listId}:`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      );
    }
  }
}

async function recordStatus(
  source: SourceId & { listId: string },
  outcome: Exclude<RefreshOutcome, { kind: "unsaved" }>,
  catalog?: { accountId: string; fetchedAt: Date },
) {
  if (
    catalog &&
    outcome.kind === "saved" &&
    !recentlyFetched(catalog.accountId)
  ) {
    const { data, error } = await supabase.rpc("record_catalog_refresh", {
      p_list_id: source.listId,
      p_provider: source.provider,
      p_source_ref: source.sourceRef,
      p_title_count: outcome.titleCount,
      p_account_id: catalog.accountId,
      p_fetched_at: catalog.fetchedAt.toISOString(),
    });
    if (data) noteCatalogFetch(catalog.accountId);
    if (!error) return;
    if (error.code !== "PGRST202") {
      console.error("Failed to record catalog refresh:", error.message);
      return;
    }
  }
  const { error } = await supabase.rpc("record_list_refresh", {
    p_list_id: source.listId,
    p_provider: source.provider,
    p_source_ref: source.sourceRef,
    p_failure_reason: outcome.kind === "failed" ? outcome.problem : null,
    p_title_count: outcome.kind === "saved" ? outcome.titleCount : null,
  });
  if (error) throw new Error(error.message);
}

const publishing = new Map<string, Promise<void>>();
let publicationsStarted = 0;

export function trackCatalogPublication(listId: string, done: Promise<void>) {
  publicationsStarted += 1;
  publishing.set(listId, done);
  const clear = () => {
    if (publishing.get(listId) === done) publishing.delete(listId);
  };
  void done.then(clear, clear);
}

/**
 * The Catalogs being published on this instance now, and how many started so
 * far. Take them before a read of the recorded statuses: one that ends during
 * the read may be missing from its rows, even when it also started during it.
 */
export function publicationsNow() {
  return { running: new Map(publishing), started: publicationsStarted };
}

/** Statuses that were read together with their Lists. */
export interface RecordedStatuses {
  statuses: StatusRow[];
  /** `publicationsNow()` from before the read. */
  publications: ReturnType<typeof publicationsNow>;
}

function problemOf(reason: string | null) {
  if (reason === null) return null;
  return (
    SOURCE_PROBLEM_REASONS.find((known) => known === reason) ?? "unavailable"
  );
}

function toStatus(row: StatusRow, provider: ProviderId) {
  return {
    provider,
    sourceRef: row.source_ref,
    lastAttemptAt: row.last_attempt_at,
    lastSuccessAt: row.last_success_at,
    titleCount: row.title_count,
    problem: problemOf(row.failure_reason),
    failingSince: row.failing_since,
  };
}

async function withCachedSuccess(
  status: ListSyncStatus | null,
  source: ListSource,
  cacheKey: string,
  authorizations?: KnownAuthorizations,
) {
  if (status?.lastSuccessAt) return status;
  const cached = await getCachedListInfo(cacheKey, source, authorizations);
  if (!cached) return status;
  return {
    provider: source.provider,
    sourceRef: source.sourceRef,
    lastAttemptAt: cached.cachedAt,
    problem: null,
    failingSince: null,
    ...status,
    lastSuccessAt: cached.cachedAt,
    titleCount: cached.titleCount,
  };
}

async function sourceStatusesOf(
  list: ConfigList,
  rows: StatusRow[],
  authorizations?: KnownAuthorizations,
) {
  const caches = sourceCaches(list);
  return Promise.all(
    caches.map(async ({ source, cacheKey }) => {
      const row = rows.find(
        (candidate) =>
          candidate.provider === source.provider &&
          candidate.source_ref === source.sourceRef,
      );
      const status = row ? toStatus(row, source.provider) : null;
      const changedSource =
        caches.length === 1 && rows.some((candidate) => candidate !== row);
      return changedSource
        ? status
        : await withCachedSuccess(status, source, cacheKey, authorizations);
    }),
  );
}

/**
 * The sync status of each List, for the Source lists it reads now, in the
 * order of `listSources` (null for a Source list that was never read). When
 * the recorded statuses cannot be read, only the cache answers: the page
 * shows Lists as waiting, not as broken.
 *
 * `recorded` statuses are read again only when a Catalog was being published
 * meanwhile, and then a failed read throws.
 */
export async function getListSyncStatuses(
  lists: ConfigList[],
  authorizations?: KnownAuthorizations,
  recorded?: RecordedStatuses,
) {
  const pending = [publishing, recorded?.publications.running].flatMap(
    (running) => lists.flatMap(({ id }) => running?.get(id) ?? []),
  );
  const mayBeStale =
    !recorded ||
    pending.length > 0 ||
    recorded.publications.started !== publicationsStarted;
  if (pending.length) await Promise.allSettled(pending);
  if (lists.length === 0) return { syncStatus: {} };
  let rows = recorded?.statuses ?? [];
  if (mayBeStale) {
    const { data, error } = await supabase
      .from("list_sync_status")
      .select("*")
      .in(
        "list_id",
        lists.map((list) => list.id),
      );
    if (error) {
      if (recorded) throw error;
      console.error("Failed to read list sync statuses:", error.message);
    }
    rows = data ?? [];
  }
  const statuses = await Promise.all(
    lists.map((list) =>
      sourceStatusesOf(
        list,
        rows.filter((row) => row.list_id === list.id),
        authorizations,
      ),
    ),
  );
  return {
    syncStatus: Object.fromEntries(
      lists.map((list, index) => [list.id, statuses[index]]),
    ),
  };
}
