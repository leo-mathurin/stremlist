import { randomUUID } from "node:crypto";
import { supabase, supabaseError } from "../lib/supabase";
import { IMDB_TITLE_ID_PATTERN } from "@stremlist/shared/constants";
import type { ActionKind, ProviderId } from "@stremlist/shared/providers";
import { joinProviderLabels, PROVIDERS } from "@stremlist/shared/providers";
import type {
  ConfigList,
  StremioStream,
} from "@stremlist/shared/stremio.types";
import { connectionPrefix, deletePrefix } from "../lib/r2-json";
import {
  getProvider,
  isProviderEnabled,
  supportsAction,
} from "../providers/registry";
import type { ActionIntent, ActionTarget } from "../providers/types";
import { ActionRefusedError } from "../providers/types";
import type { Account } from "./accounts";
import { getAccountLists } from "./accounts";
import type { ConnectionAuthorization } from "./account-context";
import {
  applyMembershipAction,
  EMPTY_MEMBERSHIP,
  forgetMembership,
  MEMBERSHIP_FRESH_MS,
  readMembership,
  scheduleMembershipRefresh,
} from "./action-membership";
import type { OwnedConnectionAccess } from "./connections";
import {
  getConnectionAccess,
  listConnectionAuthorizations,
} from "./connections";
import { markCachedListStale } from "./list-cache";
import { sourceCaches } from "./merged-lists";

const STREAM_NAME = "Stremlist";

/**
 * After a disconnect: delete what Stremlist stored for that Connection, in
 * memory and in R2 (Action membership, and the Provider's own state such as
 * Simkl's library and custom list snapshots).
 */
export async function forgetConnectionObjects(
  accountId: string,
  provider: ProviderId,
) {
  forgetConnectionMemory(accountId, provider);
  await deletePrefix(connectionPrefix(accountId, provider));
}

/** Reauthorization replaces snapshots, but the same user's history survives. */
export async function resetConnectionCaches(
  accountId: string,
  provider: ProviderId,
) {
  forgetConnectionMemory(accountId, provider);
  const prefix = connectionPrefix(accountId, provider);
  await deletePrefix(prefix, `${prefix}history/`);
}

function forgetConnectionMemory(accountId: string, provider: ProviderId) {
  forgetMembership(accountId, provider);
  getProvider(provider).forgetConnection?.(accountId);
}

async function actionConnections(
  account: Account,
  knownConnections?: ReadonlyMap<ProviderId, ConnectionAuthorization>,
) {
  if (!account.actionsEnabled) return [];
  const connected =
    knownConnections ??
    new Map(
      (await listConnectionAuthorizations(account.id)).map(
        ({ provider, ...owner }) => [provider, owner],
      ),
    );
  return account.actionProviders.flatMap((provider) => {
    const owner = connected.get(provider);
    return owner && isProviderEnabled(provider) && getProvider(provider).actions
      ? [{ provider, owner }]
      : [];
  });
}

/** The Providers that receive Actions for this Account, in the user's order. */
export async function actionProviders(
  account: Account,
  knownConnections?: ReadonlyMap<ProviderId, ConnectionAuthorization>,
) {
  return (await actionConnections(account, knownConnections)).map(
    ({ provider }) => provider,
  );
}

/** "tt123:2:5" → the series ID and the episode. */
export function parseStreamId(type: "movie" | "series", id: string) {
  const [imdbId, season, episode] = id.split(":");
  if (!IMDB_TITLE_ID_PATTERN.test(imdbId)) return null;
  if (type === "series" && season && episode) {
    const s = Number(season);
    const e = Number(episode);
    if (Number.isInteger(s) && Number.isInteger(e)) {
      return { imdbId, type, episode: { season: s, episode: e } };
    }
  }
  return { imdbId, type };
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

type ActionLinkBuilder = (
  kind: ActionKind,
  op: "add" | "remove" | "rate",
) => string;

interface SlotMember {
  provider: ProviderId;
  has: boolean;
}

function slotEntries(
  members: SlotMember[],
  labels: {
    add: (single: string | null) => string;
    has: (names: string) => string;
    remove: string;
    alreadyNote: string;
    undo: string;
  },
  link: (op: "add" | "remove") => string,
) {
  const withIt = members.filter((m) => m.has).map((m) => m.provider);
  const without = members.filter((m) => !m.has).map((m) => m.provider);
  const single =
    members.length === 1 ? PROVIDERS[members[0].provider].label : null;

  if (without.length === 0) {
    return [
      {
        name: STREAM_NAME,
        title: `${labels.has(joinProviderLabels(withIt))}\n${labels.undo}`,
        externalUrl: link("remove"),
      },
    ];
  }
  if (withIt.length === 0) {
    return [
      {
        name: STREAM_NAME,
        title: single
          ? labels.add(single)
          : `${labels.add(null)}\n${joinProviderLabels(without)}`,
        externalUrl: link("add"),
      },
    ];
  }
  return [
    {
      name: STREAM_NAME,
      title: `${labels.add(null)}\n${joinProviderLabels(without)} (${labels.alreadyNote} ${joinProviderLabels(withIt)})`,
      externalUrl: link("add"),
    },
    {
      name: STREAM_NAME,
      title: `${labels.remove}\n${joinProviderLabels(withIt)}`,
      externalUrl: link("remove"),
    },
  ];
}

/**
 * Action entries for a Title, in a fixed order: watchlist, watched, rate.
 * Rendered from cached membership only: opening a title never waits for a
 * Provider. Stale membership is refreshed in the background.
 */
export async function buildActionStreams(
  account: Account,
  target: ActionTarget,
  link: ActionLinkBuilder,
  supports: typeof supportsAction = supportsAction,
  knownConnections?: ReadonlyMap<ProviderId, ConnectionAuthorization>,
) {
  const connections = await actionConnections(account, knownConnections);
  if (connections.length === 0) return [];

  const memberships = await Promise.all(
    connections.map(async ({ provider, owner }) => {
      const stored = await readMembership(account.id, provider, owner);
      if (
        !stored ||
        Date.now() - new Date(stored.fetchedAt).getTime() > MEMBERSHIP_FRESH_MS
      ) {
        scheduleMembershipRefresh(account.id, provider);
      }
      return { provider, membership: stored?.membership ?? EMPTY_MEMBERSHIP };
    }),
  );

  const supporting = (kind: ActionKind) =>
    memberships.filter(({ provider }) => supports(provider, kind));

  const streams: StremioStream[] = [];
  const { imdbId, episode } = target;

  const watchlistMembers = supporting("watchlist").map(
    ({ provider, membership }) => ({
      provider,
      has: membership.watchlist.includes(imdbId),
    }),
  );
  if (watchlistMembers.length > 0) {
    const single = watchlistMembers.length === 1;
    streams.push(
      ...slotEntries(
        watchlistMembers,
        {
          add: (name) =>
            name ? `🔖 Add to ${name} watchlist` : "🔖 Add to watchlist",
          has: (names) =>
            single
              ? `🔖 In your ${names} watchlist`
              : `🔖 In watchlist on ${names}`,
          remove: "🔖 Remove from watchlist",
          alreadyNote: "already on",
          undo: single ? "Select to remove" : "Select to remove from all",
        },
        (op) => link("watchlist", op),
      ),
    );
  }

  const episodeKey = episode
    ? `${imdbId}:${episode.season}:${episode.episode}`
    : null;
  const episodeLabel = episode
    ? `S${pad(episode.season)}E${pad(episode.episode)}`
    : null;
  const watchedMembers = supporting("watched").map(
    ({ provider, membership }) => ({
      provider,
      has: episodeKey
        ? membership.watchedEpisodes.includes(episodeKey)
        : membership.watched.includes(imdbId),
    }),
  );
  if (watchedMembers.length > 0) {
    const single = watchedMembers.length === 1;
    const what = episodeLabel
      ? `Mark ${episodeLabel} as watched`
      : "Mark as watched";
    streams.push(
      ...slotEntries(
        watchedMembers,
        {
          add: (name) => (name ? `✅ ${what} on ${name}` : `✅ ${what}`),
          has: (names) =>
            episodeLabel
              ? `✅ ${episodeLabel} watched on ${names}`
              : `✅ Watched on ${names}`,
          remove: "✅ Mark as unwatched",
          alreadyNote: "already watched on",
          undo: single
            ? "Select to mark as unwatched"
            : "Select to mark as unwatched everywhere",
        },
        (op) => link("watched", op),
      ),
    );
  }

  const raters = supporting("rating");
  if (raters.length > 0) {
    const ratings = raters
      .map(({ provider, membership }) => ({
        provider,
        rating: membership.ratings[imdbId],
      }))
      .filter(
        (r): r is { provider: ProviderId; rating: number } =>
          typeof r.rating === "number",
      );
    const names = joinProviderLabels(raters.map((r) => r.provider));
    const series = target.type === "series" ? " series" : "";
    let title: string;
    if (ratings.length === 0) {
      title =
        raters.length === 1
          ? `⭐ Rate${series} on ${names}`
          : `⭐ Rate${series}\nFrom 1 to 10 on ${names}`;
    } else if (
      ratings.length === raters.length &&
      new Set(ratings.map((r) => r.rating)).size === 1
    ) {
      title = `⭐ Rated ${ratings[0].rating}/10, change\n${names}`;
    } else {
      title = `⭐ ${ratings.map((r) => `${r.rating}/10 on ${PROVIDERS[r.provider].label}`).join(", ")}, change`;
      if (ratings.length < raters.length) {
        const rated = new Set(ratings.map((r) => r.provider));
        title += `\nNot rated on ${joinProviderLabels(
          raters.map((r) => r.provider).filter((p) => !rated.has(p)),
        )}`;
      }
    }
    streams.push({
      name: STREAM_NAME,
      title,
      externalUrl: link("rating", "rate"),
    });
  }

  return streams;
}

/** Another worker is still updating this Simkl title. */
export class SimklWriteBusyError extends Error {
  constructor() {
    super("A Simkl update for this title is already in progress");
    this.name = "SimklWriteBusyError";
  }
}

export interface ActionOutcome {
  provider: ProviderId;
  ok: boolean;
  error?: string;
  /** Why the Provider refused the Action, for the user. */
  message?: string;
}

/**
 * Run an Action through one Connection, then update the cached membership
 * and mark stale the Catalogs of `lists` whose Source lists it changed. The
 * Provider's error is thrown; a cache update that fails is only logged.
 */
export async function performOnConnection(
  connection: OwnedConnectionAccess,
  intent: ActionIntent,
  target: ActionTarget,
  lists: ConfigList[],
) {
  const { provider } = connection;
  const actions = getProvider(provider).actions;
  if (!actions) throw new Error(`${provider} has no Actions`);
  const lease = provider === "simkl" ? randomUUID() : null;
  const signal = lease ? AbortSignal.timeout(300_000) : undefined;
  if (lease) {
    const { data, error, status } = await supabase.rpc("claim_simkl_write", {
      p_account_id: connection.accountId,
      p_imdb_id: target.imdbId,
      p_lease_token: lease,
    });
    if (error) throw supabaseError(error, status);
    if (!data) throw new SimklWriteBusyError();
  }
  try {
    signal?.throwIfAborted();
    await actions.perform(connection, intent, target, signal);
    try {
      const affected = new Set(actions.affectedSources(intent));
      await Promise.all([
        applyMembershipAction(connection, intent, target),
        ...lists
          .flatMap(sourceCaches)
          .filter(
            ({ source }) =>
              source.provider === provider && affected.has(source.sourceRef),
          )
          .map(({ cacheKey }) => markCachedListStale(cacheKey)),
      ]);
    } catch (error) {
      console.error(
        `Updating caches after an action on ${provider} failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  } finally {
    if (lease) {
      const { error } = await supabase.rpc("release_simkl_write", {
        p_account_id: connection.accountId,
        p_imdb_id: target.imdbId,
        p_lease_token: lease,
      });
      if (error)
        console.error("Releasing the Simkl title write failed:", error);
    }
  }
}

/**
 * Run an Action on each selected Provider. Afterwards the cached membership is
 * updated and the Catalogs whose Source lists changed are marked stale.
 */
export async function performAction(
  account: Account,
  providers: ProviderId[],
  intent: ActionIntent,
  target: ActionTarget,
  supports: typeof supportsAction = supportsAction,
) {
  const allowed = new Set(await actionProviders(account));
  const lists = await getAccountLists(account.id);

  return Promise.all(
    providers.map(async (provider) => {
      const actions = getProvider(provider).actions;
      if (
        !actions ||
        !allowed.has(provider) ||
        !supports(provider, intent.kind)
      ) {
        return { provider, ok: false, error: "not_available" };
      }
      const connection = await getConnectionAccess(account.id, provider);
      if (!connection) return { provider, ok: false, error: "not_connected" };
      try {
        await performOnConnection(connection, intent, target, lists);
      } catch (error) {
        if (error instanceof ActionRefusedError) {
          return {
            provider,
            ok: false,
            error: "refused",
            message: error.message,
          };
        }
        console.error(
          `Action ${intent.kind} on ${provider} failed for ${account.id}:`,
          error instanceof Error ? error.message : error,
        );
        return { provider, ok: false, error: "provider_error" };
      }
      return { provider, ok: true };
    }),
  );
}

/** Current rating of a Title on each Provider, for the rating page. */
export async function currentRatings(account: Account, imdbId: string) {
  const connections = (await actionConnections(account)).filter(
    ({ provider }) => supportsAction(provider, "rating"),
  );
  return Promise.all(
    connections.map(async ({ provider, owner }) => {
      const stored = await readMembership(account.id, provider, owner);
      return { provider, rating: stored?.membership.ratings[imdbId] ?? null };
    }),
  );
}
