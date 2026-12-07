import {
  ACCOUNT_ID_PATTERN,
  LEGACY_ALIAS_PATTERN,
} from "@stremlist/shared/constants";
import { createHash } from "node:crypto";
import { isRecord, mustString } from "../json";
import type { RpcArgs, RpcHandler } from "./rpc";
import { numberOf, rpcError, secondsFromNow } from "./rpc";
import type { Row } from "./store";
import { EPOCH, db, now, uniqueError } from "./store";

function replaceAccountConfig(args: RpcArgs) {
  const accountId = args.p_account_id;
  const account = db.getTable("accounts").find((row) => row.id === accountId);
  if (typeof accountId !== "string" || !account) {
    return rpcError("Account not found");
  }
  const items = args.p_lists;
  if (!Array.isArray(items)) return rpcError("Lists must be an array");
  if (!items.every(isRecord)) return rpcError("Each List must be an object");

  const ids = items.flatMap((item) =>
    typeof item.id === "string" ? [item.id] : [],
  );
  const lists = db.getTable("lists");
  if (
    ids.some(
      (id) =>
        !lists.some((row) => row.id === id && row.account_id === accountId),
    )
  ) {
    return rpcError("List does not belong to this account");
  }
  if (new Set(ids).size !== ids.length) return rpcError("Duplicate list ID");
  if (
    items.some(
      (item) =>
        "expected_merged_sources" in item &&
        JSON.stringify(
          lists.find((row) => row.id === item.id)?.merged_sources,
        ) !== JSON.stringify(item.expected_merged_sources),
    )
  ) {
    return rpcError("Merged Source lists changed");
  }

  const previous = listsOf(accountId);
  const deleted = lists.filter(
    (row) =>
      row.account_id === accountId &&
      !(typeof row.id === "string" && ids.includes(row.id)),
  );
  db.tables.lists = lists.filter((row) => !deleted.includes(row));

  for (const item of items) {
    const fields: Row = {
      provider: item.provider,
      source_ref: item.source_ref,
      catalog_title: item.catalog_title,
      sort_option: item.sort_option,
      display_mode: item.display_mode,
      position: item.position,
    };
    const existing = db
      .getTable("lists")
      .find((row) => row.id === item.id && row.account_id === accountId);
    if (existing) {
      const next = {
        ...existing,
        ...fields,
        ...("catalog_settings" in item
          ? { catalog_settings: item.catalog_settings }
          : {}),
        ...("merged_sources" in item
          ? { merged_sources: item.merged_sources }
          : {}),
        ...("source_label" in item ? { source_label: item.source_label } : {}),
        updated_at: now(),
      };
      const conflict = db.uniqueViolation("lists", next, existing);
      if (conflict) return { data: null, error: uniqueError(conflict) };
      Object.assign(existing, next);
    } else {
      try {
        db.insert("lists", {
          ...fields,
          id: item.id,
          account_id: accountId,
          catalog_settings: item.catalog_settings ?? {},
          merged_sources: item.merged_sources ?? [],
          source_label: item.source_label ?? null,
        });
      } catch (error) {
        return { data: null, error: uniqueError(String(error)) };
      }
    }
  }

  account.rpdb_api_key = args.p_rpdb_api_key ?? null;
  account.actions_enabled = args.p_actions_enabled ?? account.actions_enabled;
  account.action_providers =
    args.p_action_providers ?? account.action_providers;
  account.new_titles_catalog =
    args.p_new_titles_catalog ?? account.new_titles_catalog;
  account.new_titles_settings =
    args.p_new_titles_settings ?? account.new_titles_settings;
  account.poster_source = args.p_poster_source ?? account.poster_source;
  account.metadata_language =
    args.p_metadata_language ?? account.metadata_language;
  account.catalog_name_prefix =
    args.p_catalog_name_prefix ?? account.catalog_name_prefix;

  return {
    data: [{ previous_lists: previous, lists: listsOf(accountId) }],
    error: null,
  };
}

function listsOf(accountId: string) {
  return db
    .getTable("lists")
    .filter((row) => row.account_id === accountId)
    .sort(
      (a, b) =>
        numberOf(a.position, "lists.position") -
          numberOf(b.position, "lists.position") ||
        String(a.created_at).localeCompare(String(b.created_at)),
    )
    .map((row) => ({ ...row }));
}

function createAccountWithConfig(args: RpcArgs) {
  const account = db.insert("accounts", { is_active: true });
  const accountId = mustString(account.id, "accounts.id");
  const saved = replaceAccountConfig({
    p_account_id: accountId,
    p_rpdb_api_key: args.p_rpdb_api_key,
    p_lists: args.p_lists,
    p_actions_enabled: null,
    p_action_providers: null,
    p_new_titles_catalog: args.p_new_titles_catalog,
    p_new_titles_settings: args.p_new_titles_settings,
    p_poster_source: args.p_poster_source,
    p_metadata_language: args.p_metadata_language,
    p_catalog_name_prefix: args.p_catalog_name_prefix,
  });
  if (saved.error) {
    db.delete("accounts", (row) => row.id === accountId);
    return saved;
  }
  return {
    data: [{ account_id: accountId, lists: listsOf(accountId) }],
    error: null,
  };
}

function findAccount(args: RpcArgs) {
  return db.getTable("accounts").find((row) => row.id === args.p_account_id);
}

function stremioAccountContext(args: RpcArgs) {
  const outage = db.outageError("accounts") ?? db.outageError("lists");
  if (outage) return { data: null, error: outage };

  const key = args.p_key;
  if (typeof key !== "string") return { data: null, error: null };

  let account: Row | undefined;
  if (ACCOUNT_ID_PATTERN.test(key)) {
    account = db
      .getTable("accounts")
      .find((row) => row.id === key && !row.legacy_imdb_user_id);
  } else if (LEGACY_ALIAS_PATTERN.test(key)) {
    account = db
      .getTable("accounts")
      .find((row) => row.legacy_imdb_user_id === key);
  } else {
    return { data: null, error: null };
  }
  if (!account) return { data: null, error: null };

  const accountId = mustString(account.id, "accounts.id");
  const lists = db
    .getTable("lists")
    .filter((row) => row.account_id === accountId)
    .sort(
      (a, b) =>
        numberOf(a.position, "lists.position") -
          numberOf(b.position, "lists.position") ||
        String(a.created_at).localeCompare(String(b.created_at)) ||
        String(a.id).localeCompare(String(b.id)),
    )
    .map((row) => ({
      id: row.id,
      provider: row.provider,
      source_ref: row.source_ref,
      catalog_title: row.catalog_title,
      sort_option: row.sort_option,
      display_mode: row.display_mode,
      position: row.position,
      catalog_settings: row.catalog_settings,
      merged_sources: row.merged_sources,
      source_label: row.source_label,
    }));

  const connections = db
    .getTable("connections")
    .filter((row) => row.account_id === accountId)
    .sort((a, b) => String(a.provider).localeCompare(String(b.provider)))
    .map((row) => ({
      provider: row.provider,
      provider_username: row.provider_username,
      authorization_version: row.authorization_version,
    }));

  const tracked = db
    .getTable("watch_tracking")
    .some((row) => row.account_id === accountId);

  const payload = {
    account: {
      id: account.id,
      legacy_imdb_user_id: account.legacy_imdb_user_id,
      rpdb_api_key: account.rpdb_api_key,
      poster_source: account.poster_source,
      metadata_language: account.metadata_language,
      actions_enabled: account.actions_enabled,
      action_providers: account.action_providers,
      new_titles_catalog: account.new_titles_catalog,
      new_titles_settings: account.new_titles_settings,
      catalog_name_prefix: account.catalog_name_prefix,
    },
    lists,
    connections,
    tracked,
  };

  const etag = createHash("md5").update(JSON.stringify(payload)).digest("hex");
  if (typeof args.p_etag === "string" && args.p_etag === etag) {
    return { data: { etag }, error: null };
  }
  return { data: { ...payload, etag }, error: null };
}

export const accountRpcs = {
  create_account_with_config: createAccountWithConfig,
  replace_account_config: replaceAccountConfig,
  stremio_account_context: stremioAccountContext,

  request_list_prewarm(args) {
    const row = findAccount(args);
    if (!row) return { data: null, error: null };
    row.prewarm_request_generation =
      numberOf(row.prewarm_request_generation, "prewarm_request_generation") +
      1;
    if (String(row.prewarm_locked_until) <= now()) {
      row.prewarm_lease_token = args.p_lease_token;
      row.prewarm_locked_until = secondsFromNow(
        numberOf(args.p_lease_seconds, "p_lease_seconds"),
        1,
        3600,
      );
    }
    return {
      data:
        row.prewarm_lease_token === args.p_lease_token
          ? row.prewarm_request_generation
          : null,
      error: null,
    };
  },

  finish_list_prewarm(args) {
    const row = findAccount(args);
    if (!row || row.prewarm_lease_token !== args.p_lease_token) {
      return { data: null, error: null };
    }
    const pending =
      numberOf(row.prewarm_request_generation, "prewarm_request_generation") >
      numberOf(args.p_completed_generation, "p_completed_generation");
    row.prewarm_locked_until = pending
      ? secondsFromNow(
          numberOf(args.p_lease_seconds, "p_lease_seconds"),
          1,
          3600,
        )
      : EPOCH;
    if (!pending) row.prewarm_lease_token = null;
    return {
      data: pending ? row.prewarm_request_generation : null,
      error: null,
    };
  },
} satisfies Record<string, RpcHandler>;
