import type { RpcArgs, RpcHandler } from "./rpc";
import type { Row } from "./store";
import { db, now } from "./store";

function recordListRefresh(args: RpcArgs) {
  if (!db.getTable("lists").some((row) => row.id === args.p_list_id)) {
    return { data: false, error: null };
  }
  const at = now();
  const failed = args.p_failure_reason != null;
  const existing = db
    .getTable("list_sync_status")
    .find(
      (row) =>
        row.list_id === args.p_list_id &&
        row.provider === args.p_provider &&
        row.source_ref === args.p_source_ref,
    );
  const next: Row = {
    list_id: args.p_list_id,
    provider: args.p_provider,
    source_ref: args.p_source_ref,
    last_attempt_at: at,
    last_success_at: failed ? (existing?.last_success_at ?? null) : at,
    title_count: failed
      ? (existing?.title_count ?? null)
      : (args.p_title_count ?? null),
    access_denied_at:
      args.p_provider === "plex" &&
      ["not_found", "private", "needs_connection"].includes(
        String(args.p_failure_reason),
      )
        ? at
        : (existing?.access_denied_at ?? null),
    failure_reason: args.p_failure_reason ?? null,
    failing_since: failed ? (existing?.failing_since ?? at) : null,
  };
  if (existing) Object.assign(existing, next);
  else db.insert("list_sync_status", next);
  return { data: true, error: null };
}

export const sourceListRpcs = {
  record_list_refresh: recordListRefresh,
  record_catalog_refresh(args) {
    const list = db.getTable("lists").find((row) => row.id === args.p_list_id);
    const account = db
      .getTable("accounts")
      .find((row) => row.id === args.p_account_id);
    if (
      !account ||
      !list ||
      list.account_id !== account.id ||
      list.provider !== args.p_provider ||
      list.source_ref !== args.p_source_ref
    )
      return { data: false, error: null };
    const elapsed =
      Date.parse(String(args.p_fetched_at)) -
      Date.parse(String(account.last_fetched_at));
    if (
      elapsed > 0 &&
      (account.last_fetched_at === account.created_at || elapsed >= 30_000)
    )
      account.last_fetched_at = args.p_fetched_at;
    return recordListRefresh(args);
  },
} satisfies Record<string, RpcHandler>;
