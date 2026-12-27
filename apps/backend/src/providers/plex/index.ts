import { mapWithConcurrency } from "../../lib/concurrency";
import { listTypeOf } from "@stremlist/shared/providers";
import { tmdbExternalIdsStrategy } from "../../titles/tmdb";
import { OWN_LIST_FRESHNESS_MS, SHARED_LIST_FRESHNESS_MS } from "../freshness";
import { requireConnection, SourceUnavailableError } from "../types";
import type {
  ConnectionAccess,
  ProviderAdapter,
  ProviderContext,
} from "../types";
import { plexAccount } from "./auth";
import { profileLists, profileSource } from "./community";
import {
  availableSources,
  DISCOVER,
  MAX_PAGES,
  mediaPages,
  plexReader,
  titleEntries,
} from "./read";
import { mediaServers, serverLists, serverSource } from "./server";

const NEEDS_CONNECTION = "Connect Plex to read this list";

async function username(connection: ConnectionAccess) {
  return (
    connection.username ??
    (await plexAccount.fetchUsername(await connection.getAccessToken()))
  );
}

async function source(ref: string, ctx: ProviderContext, maxPages = MAX_PAGES) {
  const connection = requireConnection(ctx, NEEDS_CONNECTION);
  if (listTypeOf("plex", ref) === "plex:other")
    throw new SourceUnavailableError("not_found", "Unknown Plex list");
  const get = plexReader(connection);
  if (ref === "me/watchlist") {
    const result = await mediaPages(
      get,
      DISCOVER + "/library/sections/watchlist/all",
      undefined,
      maxPages,
    );
    return {
      complete: result.complete,
      entries: () => titleEntries(get, result.items.reverse()),
      name: undefined,
    };
  }
  const [scope, id, kind, key] = ref.split("/");
  if (scope === "servers")
    return {
      ...(await serverSource(get, id, kind, key, maxPages)),
      name: undefined,
    };
  const user = scope === "me" ? await username(connection) : id;
  return profileSource(
    get,
    user,
    scope === "me" ? id : ref.split("/").slice(2).join("/"),
    maxPages,
  );
}

export const plexProvider: ProviderAdapter = {
  id: "plex",
  freshnessMs: OWN_LIST_FRESHNESS_MS,
  freshnessFor(ref) {
    return ref.startsWith("users/")
      ? SHARED_LIST_FRESHNESS_MS
      : OWN_LIST_FRESHNESS_MS;
  },
  account: plexAccount,
  async validateSource(ref, ctx) {
    const connection = requireConnection(ctx, NEEDS_CONNECTION);
    const own = /^users\/([^/]+)\/(watchlist|watch-history|ratings)$/.exec(ref);
    if (
      own &&
      own[1].toLowerCase() === (await username(connection)).toLowerCase()
    )
      ref = "me/" + own[2];
    const result = await source(ref, ctx, 1);
    await connection.reportWorking();
    return {
      ok: true,
      ref,
      suggestedTitle: result.name,
      defaultDisplayMode: "split",
    };
  },
  async fetchSource(ref, ctx) {
    const result = await source(ref, ctx);
    const entries = await result.entries();
    await requireConnection(ctx, NEEDS_CONNECTION).reportWorking();
    return { entries, complete: result.complete };
  },
  async listConnectionSources(connection) {
    const get = plexReader(connection);
    const [lists, servers] = await Promise.all([
      availableSources(
        username(connection).then((user) => profileLists(get, user)),
      ),
      availableSources(mediaServers(get)),
    ]);
    const groups = await mapWithConcurrency(servers, 3, (server) =>
      availableSources(serverLists(get, server)),
    );
    return [...lists, ...groups.flat()];
  },
  resolutionKey(entry) {
    const tmdb = entry.externalIds?.tmdb;
    return tmdb
      ? { namespace: "plex-" + tmdb.type, externalId: String(tmdb.id) }
      : null;
  },
  resolverStrategies: [tmdbExternalIdsStrategy],
};
