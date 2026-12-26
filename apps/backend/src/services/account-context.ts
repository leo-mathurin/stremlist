import {
  ACCOUNT_ID_PATTERN,
  LEGACY_ALIAS_PATTERN,
} from "@stremlist/shared/constants";
import { listRequiresConnection } from "@stremlist/shared/list-merge";
import type { ProviderId } from "@stremlist/shared/providers";
import { isProviderId } from "@stremlist/shared/providers";
import type { AddonAccess, ConfigList } from "@stremlist/shared/stremio.types";
import { z } from "zod";
import { LruCache } from "../lib/lru";
import { supabase } from "../lib/supabase";
import type { AccountAccess } from "./accounts";
import { mapAccount, onAccountMutated } from "./accounts";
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
  validatedAt: number;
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
const aliasByAccountId = new LruCache<string, string>({ maxEntries: 5_000 });
const lastMutationByAccount = new LruCache<string, number>({
  maxEntries: 5_000,
  ttlMs: 60_000,
});
let mutationSeq = 0;
const JOIN_WINDOW_MS = 50;
const CONTEXT_TTL_MS = 1_500;
const inFlight = new Map<
  string,
  {
    promise: Promise<AccountContext | null>;
    startedAt: number;
    startedSeq: number;
    stale: boolean;
  }
>();

export function isPublicContext(context: AccountContext) {
  return (
    context.connections.size === 0 &&
    !context.tracked &&
    !context.access.account.actionsEnabled &&
    !context.lists.some(listRequiresConnection)
  );
}

function storeCachedContext(
  key: string,
  etag: string,
  context: AccountContext,
  validatedAt: number,
) {
  cache.set(key, { etag, context, validatedAt });
  if (key !== context.access.account.id) {
    aliasByAccountId.set(context.access.account.id, key);
  }
}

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
  canCommit: (accountId?: string) => boolean,
  startedAt: number,
) {
  let candidate = cached;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, error } = await supabase.rpc("stremio_account_context", {
      p_key: key,
      ...(candidate ? { p_etag: candidate.etag } : {}),
    });
    if (error) throw error;
    if (data === null) {
      if (canCommit()) cache.delete(key);
      return null;
    }

    const full = fullContextSchema.safeParse(data);
    if (full.success) {
      const context = parseContext(full.data, via);
      if (canCommit(context.access.account.id)) {
        storeCachedContext(key, full.data.etag, context, startedAt);
      }
      return context;
    }

    const etagOnly = etagOnlySchema.safeParse(data);
    if (!etagOnly.success) throw full.error;
    const unchanged = etagOnly.data;
    if (candidate && candidate.etag === unchanged.etag) {
      if (canCommit(candidate.context.access.account.id)) {
        storeCachedContext(key, candidate.etag, candidate.context, startedAt);
      }
      return candidate.context;
    }
    candidate = undefined;
  }
  throw new Error("stremio_account_context returned etag-only without a body");
}

/**
 * Load an Account's Stremio read context in one database-validated RPC call.
 * Catalog and meta bursts may reuse a validated context for 1.5 s, counted
 * from the start of its database read, unless `revalidate` is true (e.g.
 * `/manifest.json`, `/stream`) or `revalidateIf` requests a refresh. So after
 * a save on another instance, an answer can be up to 1.5 s old; a save on this
 * instance drops the context at once.
 *
 * `onHeld` tells the caller that a reused context needs care: always for an
 * account that is not public-only, and past 1.5 s for a public-only one. The
 * caller must then keep the answer out of the CDN, and revalidate before a
 * Provider read or a cache write, which would outlast the 1.5 s.
 *
 * `maxAgeMs` lengthens the reuse for public-only accounts without an RPDB key,
 * the accounts whose answers the CDN may store; only `/meta` passes it. While
 * Postgres validates a held context,
 * `whileValidating` receives it: it may be out of date, so use it only to warm
 * caches, never to authorize or answer. Never caches null results, and
 * coalesces requests for the same key only with an RPC started < 50 ms ago.
 */
export function getAccountContext(
  key: string,
  {
    revalidate = false,
    revalidateIf,
    maxAgeMs = CONTEXT_TTL_MS,
    onHeld,
    whileValidating,
  }: {
    revalidate?: boolean;
    revalidateIf?: (context: AccountContext) => boolean;
    maxAgeMs?: number;
    onHeld?: () => void;
    whileValidating?: (held: AccountContext) => void;
  } = {},
) {
  const via: AddonAccess | null = ACCOUNT_ID_PATTERN.test(key)
    ? "private"
    : LEGACY_ALIAS_PATTERN.test(key)
      ? "legacy"
      : null;
  if (!via) return Promise.resolve(null);

  const now = Date.now();
  const cached = cache.get(key);
  const age = cached ? now - cached.validatedAt : Infinity;
  if (!revalidate && cached && age < Math.max(CONTEXT_TTL_MS, maxAgeMs)) {
    const { context } = cached;
    const recent = age < CONTEXT_TTL_MS;
    const isPublic = isPublicContext(context);
    if (
      (recent || (isPublic && !context.access.account.rpdbApiKey)) &&
      !revalidateIf?.(context)
    ) {
      if (!recent || !isPublic) onHeld?.();
      return Promise.resolve(context);
    }
  }
  if (cached) whileValidating?.(cached.context);

  const running = inFlight.get(key);
  if (
    running &&
    now - running.startedAt < JOIN_WINDOW_MS &&
    (via === "private" || running.startedSeq === mutationSeq)
  ) {
    return running.promise;
  }
  if (running) running.stale = true;

  const startedSeq = mutationSeq;
  const entry = {
    promise: Promise.resolve<AccountContext | null>(null),
    startedAt: now,
    startedSeq,
    stale: false,
  };
  const canCommit = (accountId?: string) =>
    !entry.stale &&
    inFlight.get(key) === entry &&
    (accountId === undefined ||
      (lastMutationByAccount.get(accountId) ?? 0) <= startedSeq);
  const promise = fetchAccountContext(key, via, cached, canCommit, now).finally(
    () => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    },
  );
  entry.promise = promise;
  inFlight.set(key, entry);
  return promise;
}

/** Invalidate cached context on the current instance after an account mutation. */
export function invalidateAccountContext(accountId: string) {
  lastMutationByAccount.set(accountId, ++mutationSeq);
  const alias = aliasByAccountId.get(accountId);
  for (const key of alias ? [accountId, alias] : [accountId]) {
    cache.delete(key);
    const running = inFlight.get(key);
    if (running) {
      running.stale = true;
      inFlight.delete(key);
    }
  }
  aliasByAccountId.delete(accountId);
}

onAccountMutated(invalidateAccountContext);

/** For tests: forget cached Account contexts. */
export function forgetAccountContextCache() {
  cache.clear();
  aliasByAccountId.clear();
  lastMutationByAccount.clear();
  for (const running of inFlight.values()) running.stale = true;
  inFlight.clear();
}
