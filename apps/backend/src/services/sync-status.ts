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
import { getCachedListInfo } from "./list-cache";
import { sourceCaches } from "./merged-lists";
import { rememberImdbSize } from "./public-source-reads";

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
  if (source.provider === "imdb" && outcome.kind === "saved")
    rememberImdbSize(source.sourceRef, outcome.titleCount);
  if (
    catalog &&
    outcome.kind === "saved" &&
    !connection &&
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
  const writes: PromiseLike<void>[] = [];
  if (outcome.kind !== "unsaved") {
    writes.push(
      supabase
        .rpc("record_list_refresh", {
          p_list_id: source.listId,
          p_provider: source.provider,
          p_source_ref: source.sourceRef,
          p_failure_reason: problem,
          p_title_count: outcome.kind === "saved" ? outcome.titleCount : null,
        })
        .then(({ error }) => {
          if (error) throw new Error(error.message);
        }),
    );
  }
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
  for (const result of await Promise.allSettled(writes)) {
    if (result.status === "rejected") {
      console.error(
        `Failed to record the refresh of list ${source.listId}:`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      );
    }
  }
}

const publishing = new Map<string, Promise<void>>();

export function trackCatalogPublication(listId: string, done: Promise<void>) {
  publishing.set(listId, done);
  const clear = () => {
    if (publishing.get(listId) === done) publishing.delete(listId);
  };
  void done.then(clear, clear);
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
) {
  if (status?.lastSuccessAt) return status;
  const cached = await getCachedListInfo(cacheKey, source);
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

async function sourceStatusesOf(list: ConfigList, rows: StatusRow[]) {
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
      const current = changedSource
        ? status
        : await withCachedSuccess(status, source, cacheKey);
      if (
        source.provider === "imdb" &&
        current?.titleCount != null &&
        !current.problem
      )
        rememberImdbSize(source.sourceRef, current.titleCount);
      return current;
    }),
  );
}

/**
 * The sync status of each List, for the Source lists it reads now, in the
 * order of `listSources` (null for a Source list that was never read). When
 * the recorded statuses cannot be read, only the cache answers: the page
 * shows Lists as waiting, not as broken.
 */
export async function getListSyncStatuses(lists: ConfigList[]) {
  const pending = lists.flatMap(({ id }) => publishing.get(id) ?? []);
  if (pending.length) await Promise.allSettled(pending);
  if (lists.length === 0) return { syncStatus: {} };
  const { data, error } = await supabase
    .from("list_sync_status")
    .select("*")
    .in(
      "list_id",
      lists.map((list) => list.id),
    );
  if (error) {
    console.error("Failed to read list sync statuses:", error.message);
  }
  const statuses = await Promise.all(
    lists.map((list) =>
      sourceStatusesOf(
        list,
        (data ?? []).filter((row) => row.list_id === list.id),
      ),
    ),
  );
  return {
    syncStatus: Object.fromEntries(
      lists.map((list, index) => [list.id, statuses[index]]),
    ),
  };
}
