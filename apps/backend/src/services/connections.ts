import type { Tables } from "@stremlist/shared/database";
import type { ConnectionSource, ProviderId } from "@stremlist/shared/providers";
import { CONNECTION_SOURCES, isProviderId } from "@stremlist/shared/providers";
import { randomUUID } from "node:crypto";
import { decryptSecret, encryptSecret, encryptStable } from "../lib/crypto";
import { supabase, supabaseError } from "../lib/supabase";
import { invalidateAccountContext } from "./account-context";
import { revokePendingPlexGrants } from "./plex-grants";
import { sleep } from "../providers/http";
import { getProvider, isProviderEnabled } from "../providers/registry";
import type { ConnectionAccess } from "../providers/types";
import {
  ConnectionExpiredError,
  ConnectionReplacedError,
} from "../providers/types";
import type {
  ConnectionIdentity,
  KnownAuthorizations,
} from "./connection-identity";
import type { OAuthTokens } from "./oauth";
import { refreshTokens } from "./oauth";

export interface OwnedConnectionAccess extends ConnectionAccess {
  readonly identity: ConnectionIdentity;
}

const REFRESH_MARGIN_MS = 10 * 60_000;
const REFRESH_LEASE_SECONDS = 30;
const LEASE_WAIT_ATTEMPTS = 6;
const LEASE_WAIT_MS = 500;

interface StoredConnection {
  authorizationVersion: string;
  accountId: string;
  provider: ProviderId;
  username: string | null;
  accessToken: string;
  sealedToken: string;
  needsRenewal: boolean;
  refreshToken: string | null;
  expiresAt: Date | null;
  redirectUri: string;
}

function decode(row: Tables<"connections">) {
  if (!isProviderId(row.provider)) return null;
  try {
    return {
      authorizationVersion: row.authorization_version,
      accountId: row.account_id,
      provider: row.provider,
      username: row.provider_username,
      accessToken: decryptSecret(row.access_token),
      sealedToken: row.access_token,
      needsRenewal: row.needs_renewal_since != null,
      refreshToken: row.refresh_token ? decryptSecret(row.refresh_token) : null,
      expiresAt: row.expires_at ? new Date(row.expires_at) : null,
      redirectUri: row.redirect_uri,
    };
  } catch (error) {
    console.error(
      `Cannot decrypt the ${row.provider} connection of ${row.account_id}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

async function readConnection(
  accountId: string,
  provider: ProviderId,
  throwOnReadError = true,
) {
  const { data, error, status } = await supabase
    .from("connections")
    .select("*")
    .eq("account_id", accountId)
    .eq("provider", provider)
    .maybeSingle();
  if (error && throwOnReadError) throw supabaseError(error, status);
  if (error || !data) return null;
  return decode(data);
}

export async function listConnections(
  accountId: string,
  { throwOnReadError = false } = {},
) {
  const { data, error, status } = await supabase
    .from("connections")
    .select("provider, provider_username, created_at, needs_renewal_since")
    .eq("account_id", accountId);
  if (error) {
    if (throwOnReadError) throw supabaseError(error, status);
    console.error(`Failed to list connections of ${accountId}:`, error.message);
    return [];
  }
  return data.flatMap((row) =>
    isProviderId(row.provider)
      ? [
          {
            provider: row.provider,
            username: row.provider_username,
            connectedAt: row.created_at,
            needsRenewalSince: row.needs_renewal_since,
          },
        ]
      : [],
  );
}

/** The Connections of one Account, from one read that a request shares. */
export interface KnownConnections extends KnownAuthorizations {
  byProvider: ReadonlyMap<
    ProviderId,
    {
      username: string | null;
      connectedAt: string;
      needsRenewalSince: string | null;
      authorization: string;
    }
  >;
  /** The read failed: `byProvider` is empty, but Connections may exist. */
  readFailed: boolean;
}

/** The `connections` columns that `toKnownConnections` reads. */
export const KNOWN_CONNECTION_COLUMNS =
  "provider, provider_username, created_at, needs_renewal_since, authorization_version";

/**
 * Every Connection with its authorization, in one read. Server side only:
 * the authorizations must never reach the browser. Never throws.
 */
export async function readKnownConnections(accountId: string) {
  const { data, error } = await supabase
    .from("connections")
    .select(KNOWN_CONNECTION_COLUMNS)
    .eq("account_id", accountId);
  if (error) {
    console.error(`Failed to list connections of ${accountId}:`, error.message);
  }
  return toKnownConnections(accountId, data);
}

/** The Connections in these rows, or a failed read when they are null. */
export function toKnownConnections(
  accountId: string,
  rows:
    | Pick<
        Tables<"connections">,
        | "provider"
        | "provider_username"
        | "created_at"
        | "needs_renewal_since"
        | "authorization_version"
      >[]
    | null,
) {
  const known: KnownConnections = {
    accountId,
    byProvider: new Map(
      (rows ?? []).flatMap((row) =>
        isProviderId(row.provider)
          ? [
              [
                row.provider,
                {
                  username: row.provider_username,
                  connectedAt: row.created_at,
                  needsRenewalSince: row.needs_renewal_since,
                  authorization: row.authorization_version,
                },
              ] as const,
            ]
          : [],
      ),
    ),
    readFailed: rows === null,
  };
  return known;
}

/**
 * The authorization of each Connection, for state that
 * belongs to one authorization (Action membership). Server side only.
 */
export async function listConnectionAuthorizations(accountId: string) {
  const { data, error } = await supabase
    .from("connections")
    .select("provider, authorization_version")
    .eq("account_id", accountId);
  if (error) {
    console.error(`Failed to list connections of ${accountId}:`, error.message);
    return [];
  }
  return data.flatMap((row) =>
    isProviderId(row.provider)
      ? [
          {
            provider: row.provider,
            authorization: row.authorization_version,
          },
        ]
      : [],
  );
}

/**
 * Save a new authorization, encrypted. It replaces a refused one, and in the
 * same transaction the detection history of Connection-only Source lists
 * that belonged to another Provider user is forgotten (ADR 0007).
 */
export async function saveConnection(
  accountId: string,
  provider: ProviderId,
  tokens: OAuthTokens,
  username: string | null,
  redirectUri: string,
) {
  const { error } = await supabase.rpc("save_connection", {
    p_account_id: accountId,
    p_provider: provider,
    p_provider_username: username,
    p_access_token:
      provider === "plex"
        ? encryptStable(tokens.accessToken)
        : encryptSecret(tokens.accessToken),
    p_refresh_token: tokens.refreshToken
      ? encryptSecret(tokens.refreshToken)
      : null,
    p_expires_at: tokens.expiresAt?.toISOString() ?? null,
    p_scope: tokens.scope,
    p_redirect_uri: redirectUri,
  });
  if (error) {
    if (
      provider !== "plex" ||
      (await readConnection(accountId, provider, true))?.accessToken !==
        tokens.accessToken
    )
      throw error;
  }
  invalidateAccountContext(accountId);
  if (provider === "plex") await revokePendingPlexGrants(accountId);
}

async function updateTokens(
  refreshed: StoredConnection,
  leaseToken: string,
  tokens: OAuthTokens,
) {
  const sealedToken = encryptSecret(tokens.accessToken);
  const { data, error, status } = await supabase
    .from("connections")
    .update({
      access_token: sealedToken,
      ...(tokens.refreshToken
        ? { refresh_token: encryptSecret(tokens.refreshToken) }
        : {}),
      expires_at: tokens.expiresAt?.toISOString() ?? null,
      needs_renewal_since: null,
      updated_at: new Date().toISOString(),
    })
    .eq("account_id", refreshed.accountId)
    .eq("provider", refreshed.provider)
    .eq("access_token", refreshed.sealedToken)
    .eq("refresh_lease_token", leaseToken)
    .select("account_id");
  if (error) throw supabaseError(error, status);
  return data.length > 0 ? sealedToken : null;
}

async function setNeedsRenewal(connection: StoredConnection, refused: boolean) {
  const query = supabase
    .from("connections")
    .update({ needs_renewal_since: refused ? new Date().toISOString() : null })
    .eq("account_id", connection.accountId)
    .eq("provider", connection.provider)
    .eq("access_token", connection.sealedToken);
  const { error } = await (refused
    ? query.is("needs_renewal_since", null)
    : query.not("needs_renewal_since", "is", null));
  if (error) {
    console.error(
      `Failed to ${refused ? "mark" : "clear"} the renewal of the ${connection.provider} connection of ${connection.accountId}:`,
      error.message,
    );
  }
  return !error;
}

/**
 * Revoke the token (best effort), then delete the Connection in one
 * transaction with the detection history that belongs to it and the sync
 * statuses of `sources`, the Source lists on this Provider that were read
 * through it.
 */
export async function deleteConnection(
  accountId: string,
  provider: ProviderId,
  sources: { listId: string; sourceRef: string }[],
) {
  const stored =
    provider !== "plex" && isProviderEnabled(provider)
      ? await readConnection(accountId, provider)
      : null;
  if (stored) {
    try {
      await (
        getProvider(provider).account ?? getProvider(provider).oauth
      )?.revoke?.(stored.accessToken, stored.refreshToken);
    } catch (error) {
      console.error(
        `Failed to revoke the ${provider} token of ${accountId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  const { error } = await supabase.rpc("delete_connection", {
    p_account_id: accountId,
    p_provider: provider,
    p_list_ids: sources.map((source) => source.listId),
    p_source_refs: sources.map((source) => source.sourceRef),
  });
  if (error) throw error;
  invalidateAccountContext(accountId);
  if (provider === "plex") await revokePendingPlexGrants(accountId);
}

function isFresh(connection: StoredConnection) {
  return (
    !connection.expiresAt ||
    connection.expiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS
  );
}

function isUsable(connection: StoredConnection) {
  return !connection.expiresAt || connection.expiresAt.getTime() > Date.now();
}

async function refreshUnderLease(connection: StoredConnection) {
  const { accountId, provider } = connection;
  const leaseToken = randomUUID();
  const {
    data: claimed,
    error,
    status,
  } = await supabase.rpc("claim_connection_refresh", {
    p_account_id: accountId,
    p_provider: provider,
    p_lease_seconds: REFRESH_LEASE_SECONDS,
    p_lease_token: leaseToken,
  });
  if (error) throw supabaseError(error, status);

  if (claimed) {
    try {
      const latest = (await readConnection(accountId, provider)) ?? connection;
      if (isFresh(latest)) return latest;
      if (!latest.refreshToken) {
        await setNeedsRenewal(latest, true);
        throw new ConnectionExpiredError(provider);
      }
      let tokens: OAuthTokens;
      try {
        tokens = await refreshTokens(
          provider,
          latest.refreshToken,
          latest.redirectUri,
        );
      } catch (refreshError) {
        if (refreshError instanceof ConnectionExpiredError) {
          await setNeedsRenewal(latest, true);
          const current = await readConnection(accountId, provider);
          if (
            current &&
            current.authorizationVersion !== latest.authorizationVersion
          ) {
            return current;
          }
        }
        throw refreshError;
      }
      const sealedToken = await updateTokens(latest, leaseToken, tokens);
      if (!sealedToken) {
        const current = await readConnection(accountId, provider);
        if (current && isUsable(current)) return current;
        if (current?.needsRenewal) throw new ConnectionExpiredError(provider);
        throw new Error(`Could not refresh the ${provider} connection`);
      }
      return {
        ...latest,
        accessToken: tokens.accessToken,
        sealedToken,
        needsRenewal: false,
        refreshToken: tokens.refreshToken ?? latest.refreshToken,
        expiresAt: tokens.expiresAt,
      };
    } finally {
      await supabase.rpc("release_connection_refresh", {
        p_account_id: accountId,
        p_provider: provider,
        p_lease_token: leaseToken,
      });
    }
  }

  for (let attempt = 0; attempt < LEASE_WAIT_ATTEMPTS; attempt++) {
    await sleep(LEASE_WAIT_MS);
    const latest = await readConnection(accountId, provider);
    if (latest && isFresh(latest)) return latest;
    if (latest?.needsRenewal && !isUsable(latest))
      throw new ConnectionExpiredError(provider);
  }
  if (isUsable(connection)) return connection;
  throw new Error(`Could not refresh the ${provider} connection`);
}

/**
 * Access to an Account's Connection with a Provider, or null if there is
 * none. Tokens are decrypted and refreshed only when a request needs them.
 * The access stays with the authorization it started with: when the user
 * connects again in the meantime, it gives no token of the new one.
 * A failed read also gives null, unless `throwOnReadError` is set: then the
 * caller can tell a lost connection to the database from a missing
 * Connection.
 */
export async function getConnectionAccess(
  accountId: string,
  provider: ProviderId,
  options: { throwOnReadError?: boolean } = {},
) {
  const stored = await readConnection(
    accountId,
    provider,
    options.throwOnReadError ?? false,
  );
  if (!stored) return null;
  let current = stored;
  return {
    accountId,
    provider,
    get username() {
      return current.username;
    },
    get authorization() {
      return current.authorizationVersion;
    },
    get identity() {
      return {
        accountId,
        provider,
        authorization: current.authorizationVersion,
      };
    },
    async getAccessToken() {
      if (!isFresh(current)) {
        const renewed = await refreshUnderLease(current);
        if (renewed.authorizationVersion !== stored.authorizationVersion) {
          throw new ConnectionReplacedError(provider);
        }
        current = renewed;
      }
      return current.accessToken;
    },
    async reportRefused() {
      current.needsRenewal = true;
      await setNeedsRenewal(current, true);
    },
    async reportWorking() {
      const working = current;
      if (!working.needsRenewal) return;
      working.needsRenewal = false;
      if (!(await setNeedsRenewal(working, false))) working.needsRenewal = true;
    },
  };
}

/**
 * Every Source list that a Connection unlocks: the Provider's static ones,
 * then the user's own lists that the Provider lists (without the static
 * ones again). Without a Connection, or when the Provider is turned off,
 * only the static ones. A failed listing is logged and leaves the user's
 * own lists out.
 */
export async function connectionSources(
  accountId: string,
  provider: ProviderId,
) {
  const staticSources = CONNECTION_SOURCES[provider] ?? [];
  const connection = isProviderEnabled(provider)
    ? await getConnectionAccess(accountId, provider)
    : null;
  if (!connection) return staticSources;
  let own: ConnectionSource[] = [];
  try {
    own =
      (await getProvider(provider).listConnectionSources?.(connection)) ?? [];
  } catch (error) {
    console.error(
      `Listing ${provider} sources for ${accountId} failed:`,
      error instanceof Error ? error.message : error,
    );
  }
  const seen = new Set(staticSources.map((source) => source.ref));
  return [...staticSources, ...own.filter((source) => !seen.has(source.ref))];
}
