import {
  ACCOUNT_ID_PATTERN,
  LEGACY_ALIAS_PATTERN,
} from "@stremlist/shared/constants";
import type { ProviderId } from "@stremlist/shared/providers";
import { isProviderId } from "@stremlist/shared/providers";
import type { AddonAccess, ConfigList } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { LruCache } from "../lib/lru";
import { supabase } from "../lib/supabase";
import type { AccountAccess } from "./accounts";
import { mapAccount } from "./accounts";
import type { KnownAuthorizations } from "./connection-identity";
import { listRowSchema, mapList } from "./list-rows";

export interface ConnectionAuthorization {
  provider: ProviderId;
  username: string | null;
  authorization: string;
}

export interface AccountContext {
  access: AccountAccess;
  lists: ConfigList[];
  connections: ReadonlyMap<ProviderId, ConnectionAuthorization>;
  authorizations: KnownAuthorizations;
  tracked: boolean;
}

interface CachedContext {
  etag: string;
  context: AccountContext;
}

const contextAccountSchema = z.object({
  id: z.string(),
  legacy_imdb_user_id: z.string().nullable(),
  rpdb_api_key: z.string().nullable(),
  poster_source: z.string(),
  metadata_language: z.string(),
  actions_enabled: z.boolean(),
  action_providers: z.array(z.string()),
  new_titles_catalog: z.boolean(),
  new_titles_settings: z.unknown(),
  catalog_name_prefix: z.boolean(),
});

const contextConnectionSchema = z.object({
  provider: z.string(),
  provider_username: z.string().nullable(),
  authorization_version: z.string(),
});

const fullContextSchema = z.object({
  etag: z.string(),
  account: contextAccountSchema,
  lists: z.array(listRowSchema),
  connections: z.array(contextConnectionSchema),
  tracked: z.boolean(),
});

const etagOnlySchema = z.strictObject({
  etag: z.string(),
});

const cache = new LruCache<string, CachedContext>({ maxEntries: 5_000 });
const JOIN_WINDOW_MS = 50;
const inFlight = new Map<
  string,
  { promise: Promise<AccountContext | null>; startedAt: number }
>();

function parseContext(
  data: z.infer<typeof fullContextSchema>,
  via: AddonAccess,
) {
  const account = mapAccount(data.account);
  const lists = data.lists
    .map(mapList)
    .filter((list): list is ConfigList => !!list);
  const connections = new Map<ProviderId, ConnectionAuthorization>();
  for (const row of data.connections) {
    if (!isProviderId(row.provider)) continue;
    connections.set(row.provider, {
      provider: row.provider,
      username: row.provider_username,
      authorization: row.authorization_version,
    });
  }
  const context: AccountContext = {
    access: { account, via },
    lists,
    connections,
    authorizations: { accountId: account.id, byProvider: connections },
    tracked: data.tracked,
  };
  return context;
}

async function fetchAccountContext(
  key: string,
  via: AddonAccess,
  cached: CachedContext | undefined,
) {
  let candidate = cached;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, error } = await supabase.rpc("stremio_account_context", {
      p_key: key,
      ...(candidate ? { p_etag: candidate.etag } : {}),
    });
    if (error) throw error;
    if (data === null) {
      cache.delete(key);
      return null;
    }

    const full = fullContextSchema.safeParse(data);
    if (full.success) {
      const context = parseContext(full.data, via);
      cache.set(key, { etag: full.data.etag, context });
      return context;
    }

    const etagOnly = etagOnlySchema.safeParse(data);
    if (!etagOnly.success) throw full.error;
    const unchanged = etagOnly.data;
    if (candidate && candidate.etag === unchanged.etag) {
      cache.set(key, candidate);
      return candidate.context;
    }
    candidate = undefined;
  }
  throw new Error("stremio_account_context returned etag-only without a body");
}

/**
 * Load an Account's Stremio read context in one database-validated RPC call.
 * Always validates the cached etag against Postgres (zero staleness), never
 * caches null results, and coalesces requests for the same key only with an
 * RPC that started less than 50 ms earlier, so a joined answer is never older
 * than one short round trip.
 */
export function getAccountContext(key: string) {
  const via: AddonAccess | null = ACCOUNT_ID_PATTERN.test(key)
    ? "private"
    : LEGACY_ALIAS_PATTERN.test(key)
      ? "legacy"
      : null;
  if (!via) return Promise.resolve(null);

  const now = Date.now();
  const running = inFlight.get(key);
  if (running && now - running.startedAt < JOIN_WINDOW_MS) {
    return running.promise;
  }

  const cached = cache.get(key);
  const promise = fetchAccountContext(key, via, cached).finally(() => {
    if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
  });
  inFlight.set(key, { promise, startedAt: now });
  return promise;
}

/** For tests: forget cached Account contexts. */
export function forgetAccountContextCache() {
  cache.clear();
  inFlight.clear();
}
