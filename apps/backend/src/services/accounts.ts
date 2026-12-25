import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import {
  ACCOUNT_ID_PATTERN,
  DEFAULT_SORT_OPTION,
  LEGACY_ALIAS_PATTERN,
} from "@stremlist/shared/constants";
import type { DisplayMode } from "@stremlist/shared/constants";
import type { MetadataLanguage } from "@stremlist/shared/metadata-language";
import {
  DEFAULT_METADATA_LANGUAGE,
  isMetadataLanguage,
} from "@stremlist/shared/metadata-language";
import type { PosterSource } from "@stremlist/shared/poster";
import {
  DEFAULT_POSTER_SOURCE,
  isPosterSource,
} from "@stremlist/shared/poster";
import type { Tables } from "@stremlist/shared/database";
import { listRequiresConnection } from "@stremlist/shared/list-merge";
import type { ListSource } from "@stremlist/shared/list-merge";
import type { ProviderId } from "@stremlist/shared/providers";
import { isProviderId } from "@stremlist/shared/providers";
import type {
  AccountConfigInput,
  AddonAccess,
  ConfigList,
  NewTitlesSettings,
} from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { LruCache } from "../lib/lru";
import { supabase, supabaseError } from "../lib/supabase";
import { newTitlesSettingsSchema } from "./catalog-settings";
import { deleteCachedList } from "./list-cache";
import { listRowSchema, mapList, toStoredSources } from "./list-rows";
import { unusedSourceCaches } from "./merged-lists";

type AccountMutationListener = (accountId: string) => void;
const mutationListeners = new Set<AccountMutationListener>();

/** Subscribe to account config mutations (used to invalidate cached contexts). */
export function onAccountMutated(listener: AccountMutationListener) {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

function notifyAccountMutated(accountId: string) {
  for (const listener of mutationListeners) listener(accountId);
}

type AccountRow = Tables<"accounts">;

export interface Account {
  id: string;
  legacyImdbUserId: string | null;
  rpdbApiKey: string | null;
  /** Where its posters come from (see `choosePoster`). */
  posterSource: PosterSource;
  /** The language of Titles and descriptions in Stremio. */
  metadataLanguage: MetadataLanguage;
  actionsEnabled: boolean;
  actionProviders: ProviderId[];
  /** Whether the manifest offers the "New titles" catalog (ADR 0007). */
  newTitlesCatalog: boolean;
  newTitlesSettings?: NewTitlesSettings;
  /** Whether its Catalog names start with "Stremlist". */
  catalogNamePrefix: boolean;
  lastFetchedAt: string;
}

/**
 * How a request reached the Account. "legacy" requests come through a Legacy
 * alias (the key of a v1 install, such as `ur…`), which anyone can guess, so they never read through a
 * Connection and never see the Account ID (ADR 0001).
 */
export interface AccountAccess {
  account: Account;
  via: AddonAccess;
}

/**
 * The Lists that a request may see. A Legacy alias can be guessed, so it
 * never sees the Lists that only a Connection can read.
 */
export function visibleLists({ via }: AccountAccess, lists: ConfigList[]) {
  return via === "private"
    ? lists
    : lists.filter((list) => !listRequiresConnection(list));
}

export interface ListInput {
  id?: string;
  provider: ProviderId;
  sourceRef: string;
  catalogTitle?: string;
  sortOption: string;
  displayMode: DisplayMode;
  position: number;
  catalogSettings?: CatalogSettings;
  mergedSources?: ListSource[];
  sourceLabel?: string;
  /**
   * The client omitted the merged Source lists, so `mergedSources` are the
   * saved ones: keep them, and refuse the save if another save changed them.
   */
  keptMergedSources?: boolean;
}

/** A concurrent save changed merged Source lists that this save kept. */
export class MergedSourcesChangedError extends Error {}

export type AccountRowFields = Pick<
  AccountRow,
  | "id"
  | "legacy_imdb_user_id"
  | "rpdb_api_key"
  | "poster_source"
  | "metadata_language"
  | "actions_enabled"
  | "action_providers"
  | "new_titles_catalog"
  | "catalog_name_prefix"
> & { new_titles_settings?: unknown; last_fetched_at?: string };

export function mapAccount(row: AccountRowFields) {
  const account: Account = {
    id: row.id,
    legacyImdbUserId: row.legacy_imdb_user_id,
    rpdbApiKey: row.rpdb_api_key,
    posterSource: isPosterSource(row.poster_source)
      ? row.poster_source
      : DEFAULT_POSTER_SOURCE,
    metadataLanguage: isMetadataLanguage(row.metadata_language)
      ? row.metadata_language
      : DEFAULT_METADATA_LANGUAGE,
    actionsEnabled: row.actions_enabled,
    actionProviders: row.action_providers.filter(isProviderId),
    newTitlesCatalog: row.new_titles_catalog,
    newTitlesSettings: newTitlesSettingsSchema.safeParse(
      row.new_titles_settings,
    ).data,
    catalogNamePrefix: row.catalog_name_prefix,
    lastFetchedAt: row.last_fetched_at ?? "",
  };
  return account;
}

/** How an Addon URL key reaches its Account, and the column that holds it. */
export function accountKeyLookup(key: string) {
  if (ACCOUNT_ID_PATTERN.test(key)) {
    return { via: "private", column: "id" } as const;
  }
  if (LEGACY_ALIAS_PATTERN.test(key)) {
    return { via: "legacy", column: "legacy_imdb_user_id" } as const;
  }
  return null;
}

/**
 * The access that a found Account row gives. An Account that has a Legacy
 * alias is reachable only through that alias, so its internal ID is never a
 * second way in.
 */
export function accessTo(row: AccountRowFields | null, via: AddonAccess) {
  if (!row || (via === "private" && row.legacy_imdb_user_id)) return null;
  return { account: mapAccount(row), via } satisfies AccountAccess;
}

/**
 * Find the Account behind an Addon URL key: a generated Account ID or a
 * Legacy alias.
 */
export async function resolveAccountKey(key: string) {
  const lookup = accountKeyLookup(key);
  if (!lookup) return null;
  const { data, error } = await supabase
    .from("accounts")
    .select("*")
    .eq(lookup.column, key)
    .maybeSingle();
  if (error) throw error;
  return accessTo(data, lookup.via);
}

/**
 * Old installs pointed Stremio at `/ur…/manifest.json` (or `/p.…/`) directly.
 * Keep that working: the first manifest request creates a legacy Account
 * whose only List is the IMDb watchlist of that user. The caller checks that
 * the key is an IMDb user ID or a `p.` handle.
 */
export async function ensureLegacyAccount(imdbUserId: string) {
  const existing = await resolveAccountKey(imdbUserId);
  if (existing) {
    await supabase
      .from("accounts")
      .update({ is_active: true })
      .eq("id", existing.account.id);
    return existing;
  }

  const { data, error } = await supabase
    .from("accounts")
    .upsert(
      { legacy_imdb_user_id: imdbUserId, is_active: true },
      { onConflict: "legacy_imdb_user_id" },
    )
    .select("*")
    .single();
  if (error) {
    console.error(
      `Failed to create legacy account ${imdbUserId}:`,
      error.message,
    );
    throw error;
  }

  const { error: listError } = await supabase.from("lists").insert({
    account_id: data.id,
    provider: "imdb",
    source_ref: imdbUserId,
    catalog_title: "",
    sort_option: DEFAULT_SORT_OPTION,
    position: 0,
  });
  if (listError && listError.code !== "23505") {
    console.error(
      `Failed to seed the default list for ${imdbUserId}:`,
      listError.message,
    );
    throw listError;
  }

  return { account: mapAccount(data), via: "legacy" } satisfies AccountAccess;
}

export async function getAccountLists(accountId: string) {
  const { data, error, status } = await supabase
    .from("lists")
    .select("*")
    .eq("account_id", accountId)
    .order("position", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) {
    console.error(`Failed to fetch lists for ${accountId}:`, error.message);
    throw supabaseError(error, status);
  }
  return mapLists(data);
}

/** The Account's Lists that the request may see (see visibleLists). */
export async function getVisibleLists(access: AccountAccess) {
  return visibleLists(access, await getAccountLists(access.account.id));
}

function toStoredLists(lists: ListInput[]) {
  return lists.map((list) => ({
    ...(list.id ? { id: list.id } : {}),
    provider: list.provider,
    source_ref: list.sourceRef,
    catalog_title: list.catalogTitle ?? "",
    sort_option: list.sortOption,
    display_mode: list.displayMode,
    position: list.position,
    ...(list.catalogSettings === undefined
      ? {}
      : { catalog_settings: { ...list.catalogSettings } }),
    ...(list.keptMergedSources
      ? { expected_merged_sources: toStoredSources(list.mergedSources ?? []) }
      : { merged_sources: toStoredSources(list.mergedSources ?? []) }),
    source_label: list.sourceLabel ?? null,
  }));
}

export function mapLists(rows: unknown) {
  return z
    .array(listRowSchema)
    .parse(rows)
    .map(mapList)
    .filter((list): list is ConfigList => !!list);
}

function toStoredNewTitles(settings: NewTitlesSettings | undefined) {
  if (!settings) return undefined;
  return { ...settings, catalogSettings: { ...settings.catalogSettings } };
}

/**
 * Create an Account with a generated ID and its first Lists and settings, in
 * one transaction. Returns the private Account ID and the saved Lists.
 */
export async function createAccountWithConfig(
  lists: ListInput[],
  rpdbApiKey: string | null,
  settings: Pick<
    AccountConfigInput,
    "newTitles" | "posterSource" | "metadataLanguage" | "catalogNamePrefix"
  > = {},
) {
  const { data, error } = await supabase.rpc("create_account_with_config", {
    p_rpdb_api_key: rpdbApiKey,
    p_lists: toStoredLists(lists),
    p_new_titles_catalog: settings.newTitles?.enabled ?? null,
    p_new_titles_settings: toStoredNewTitles(settings.newTitles?.settings),
    p_poster_source: settings.posterSource ?? null,
    p_catalog_name_prefix: settings.catalogNamePrefix ?? null,
    p_metadata_language: settings.metadataLanguage ?? null,
  });
  if (error) {
    console.error("Failed to create an account:", error.message);
    throw error;
  }
  return { accountId: data[0].account_id, lists: mapLists(data[0].lists) };
}

/**
 * Replace an Account's Lists and settings in one transaction. The caches
 * that the save left unused (removed Lists and Source lists, compared with
 * the Lists that the transaction replaced) are deleted afterwards: R2 cannot
 * join the transaction.
 */
export async function replaceAccountConfig(
  accountId: string,
  lists: ListInput[],
  rpdbApiKey: string | null,
  settings: Pick<
    AccountConfigInput,
    | "actions"
    | "newTitles"
    | "posterSource"
    | "metadataLanguage"
    | "catalogNamePrefix"
  > = {},
) {
  const {
    actions,
    newTitles,
    posterSource,
    metadataLanguage,
    catalogNamePrefix,
  } = settings;
  const { data, error } = await supabase.rpc("replace_account_config", {
    p_account_id: accountId,
    p_rpdb_api_key: rpdbApiKey,
    p_lists: toStoredLists(lists),
    p_actions_enabled: actions?.enabled ?? null,
    p_action_providers: actions?.providers ?? null,
    p_new_titles_catalog: newTitles?.enabled ?? null,
    p_new_titles_settings: toStoredNewTitles(newTitles?.settings),
    p_poster_source: posterSource ?? null,
    p_catalog_name_prefix: catalogNamePrefix ?? null,
    p_metadata_language: metadataLanguage ?? null,
  });
  if (error) {
    if (error.message === "Merged Source lists changed") {
      throw new MergedSourcesChangedError();
    }
    throw error;
  }

  notifyAccountMutated(accountId);
  const result = data[0];
  const saved = mapLists(result.lists);
  const unused = unusedSourceCaches(mapLists(result.previous_lists), saved);
  const cleanup = await Promise.allSettled(
    unused.map((key) => deleteCachedList(key)),
  );
  cleanup.forEach((outcome, index) => {
    if (outcome.status === "rejected") {
      console.error(
        `Failed to delete the unused R2 cache ${unused[index]}:`,
        outcome.reason,
      );
    }
  });

  return saved;
}

/**
 * Delete an Account with everything that cascades from it. Only for an
 * Account that was just created and has no cached Catalogs yet.
 */
export async function deleteAccount(accountId: string) {
  const { error } = await supabase
    .from("accounts")
    .delete()
    .eq("id", accountId);
  if (error) {
    console.error(`Failed to delete account ${accountId}:`, error.message);
  }
  notifyAccountMutated(accountId);
}

const LAST_FETCHED_THROTTLE_MS = 30_000;
const recentFetchedWrites = new LruCache<string, true>({
  maxEntries: 10_000,
  ttlMs: LAST_FETCHED_THROTTLE_MS,
});

export function recentlyFetched(accountId: string) {
  return recentFetchedWrites.has(accountId);
}

export function noteCatalogFetch(accountId: string) {
  if (!recentFetchedWrites.has(accountId))
    recentFetchedWrites.set(accountId, true);
}

/** For tests: forget recent catalog-path `last_fetched_at` writes. */
export function forgetLastFetchedThrottle() {
  recentFetchedWrites.clear();
}

/**
 * Remember when the Account was last read from its Providers. Never throws:
 * a failed write is logged and must not fail the read that it describes.
 * Catalog-path callers pass `{ throttle: true }` to skip repeat writes within
 * 30 seconds on the same instance; manual refreshes never throttle.
 */
export async function markAccountFetched(
  accountId: string,
  at = new Date(),
  { throttle = false } = {},
) {
  if (throttle && recentlyFetched(accountId)) return;
  recentFetchedWrites.set(accountId, true);
  const { error } = await supabase
    .from("accounts")
    .update({ last_fetched_at: at.toISOString() })
    .eq("id", accountId);
  if (error) {
    recentFetchedWrites.delete(accountId);
    console.error(
      `Failed to update last_fetched_at of ${accountId}:`,
      error.message,
    );
  }
}
