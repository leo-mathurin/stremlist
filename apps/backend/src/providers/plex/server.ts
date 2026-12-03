import { BlockList, isIPv4 } from "node:net";
import { z } from "zod";
import type { ConnectionSource } from "@stremlist/shared/providers";
import { SourceUnavailableError } from "../types";
import { availableSources, MAX_PAGES, mediaPages, titleEntries } from "./read";
import type { Reader } from "./read";

const resources = z.array(
  z.object({
    clientIdentifier: z.string(),
    name: z.string(),
    provides: z.string(),
    accessToken: z.string().nullish(),
    connections: z.array(
      z.object({ uri: z.string(), local: z.boolean(), relay: z.boolean() }),
    ),
  }),
);
type Server = z.infer<typeof resources>[number];

const reserved = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  reserved.addSubnet(network, bits);

/** Plex controls these records and encodes their IPv4 destination in the first label. */
export function remoteOrigin(uri: string) {
  if (!URL.canParse(uri)) return null;
  const url = new URL(uri);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return null;
  const match = /^([\d-]+)\.[0-9a-f]{32}\.plex\.direct$/.exec(url.hostname);
  const ip = match?.[1].replaceAll("-", ".");
  return ip && isIPv4(ip) && !reserved.check(ip) ? url.origin : null;
}

export async function mediaServers(get: Reader) {
  const data = await get("https://plex.tv/api/v2/resources", {
    query: { includeHttps: "1", includeRelay: "1" },
  });
  return resources
    .parse(data)
    .filter(
      (s) =>
        s.provides.split(",").includes("server") &&
        s.accessToken &&
        /^[\w-]+$/.test(s.clientIdentifier),
    );
}

const sections = z.object({
  MediaContainer: z.object({
    Directory: z
      .array(
        z.object({
          key: z.string().regex(/^\d+$/),
          title: z.string(),
          type: z.string(),
        }),
      )
      .optional(),
  }),
});

async function selectServer(get: Reader, server: Server) {
  if (!server.accessToken)
    throw new SourceUnavailableError("private", "Missing Plex server grant");
  const serverHeaders = {
    Accept: "application/json",
    "X-Plex-Token": server.accessToken,
    "X-Plex-Product": "Stremlist",
  };
  const endpoints = server.connections
    .filter((c) => !c.local)
    .sort((a, b) => Number(a.relay) - Number(b.relay));
  let failure: unknown;
  let denied: SourceUnavailableError | undefined;
  for (const endpoint of endpoints) {
    const origin = remoteOrigin(endpoint.uri);
    if (!origin) continue;
    try {
      const readIdentity = () =>
        get(origin + "/identity", {
          serverHeaders,
          timeoutMs: endpoint.relay ? 12_000 : 5_000,
        });
      const data = await readIdentity().catch((error) => {
        if (
          endpoint.relay &&
          error instanceof Error &&
          error.name === "TimeoutError"
        )
          return readIdentity();
        throw error;
      });
      const identity = z
        .object({ MediaContainer: z.object({ machineIdentifier: z.string() }) })
        .parse(data);
      if (identity.MediaContainer.machineIdentifier !== server.clientIdentifier)
        continue;
      return { origin, serverHeaders };
    } catch (error) {
      failure = error;
      if (error instanceof SourceUnavailableError && error.reason === "private")
        denied = error;
    }
  }
  if (denied) throw denied;
  throw new SourceUnavailableError(
    "unavailable",
    "This Plex Media Server needs a secure remote connection",
    { cause: failure },
  );
}

async function videoLibraries(
  get: Reader,
  origin: string,
  serverHeaders: Record<string, string>,
) {
  const data = await get(origin + "/library/sections", { serverHeaders });
  return (sections.parse(data).MediaContainer.Directory ?? []).filter(
    (l) => l.type === "movie" || l.type === "show",
  );
}

export async function serverLists(get: Reader, server: Server) {
  const { origin, serverHeaders } = await selectServer(get, server);
  const base = "servers/" + server.clientIdentifier + "/";
  const lists: ConnectionSource[] = [];
  for (const library of await availableSources(
    videoLibraries(get, origin, serverHeaders),
  )) {
    const type = library.type === "movie" ? "movie" : "series";
    lists.push({
      ref: base + "library/" + library.key,
      label: server.name + " · " + library.title,
      kind: "list",
      defaultDisplayMode: type,
      titleType: type,
    });
    const collections = await availableSources(
      mediaPages(
        get,
        origin + "/library/sections/" + library.key + "/collections",
        serverHeaders,
      ).then((page) => page.items),
    );
    for (const row of collections) {
      if (row.type === "collection")
        lists.push({
          ref: base + "collection/" + row.ratingKey,
          label: server.name + " · " + row.title + " (collection)",
          kind: "collection",
          defaultDisplayMode: type,
          titleType: type,
        });
    }
  }
  const playlists = await availableSources(
    mediaPages(get, origin + "/playlists", serverHeaders).then(
      (page) => page.items,
    ),
  );
  for (const row of playlists) {
    if (row.playlistType === "video")
      lists.push({
        ref: base + "playlist/" + row.ratingKey,
        label: server.name + " · " + row.title + " (playlist)",
        kind: "list",
        defaultDisplayMode: "split",
      });
  }
  return lists;
}

export async function serverSource(
  get: Reader,
  id: string,
  kind: string,
  key: string,
  maxPages = MAX_PAGES,
) {
  const server = (await mediaServers(get)).find(
    (s) => s.clientIdentifier === id,
  );
  if (!server)
    throw new SourceUnavailableError(
      "not_found",
      "This Plex Media Server is no longer shared",
    );
  const { origin, serverHeaders } = await selectServer(get, server);
  if (
    kind === "library" &&
    !(await videoLibraries(get, origin, serverHeaders)).some(
      (l) => l.key === key,
    )
  )
    throw new SourceUnavailableError(
      "not_found",
      "This Plex video library is unavailable",
    );
  const path =
    kind === "library"
      ? "/library/sections/" + key + "/all"
      : kind === "collection"
        ? "/library/collections/" + key + "/children"
        : "/playlists/" + key + "/items";
  const result = await mediaPages(get, origin + path, serverHeaders, maxPages);
  return {
    complete: result.complete,
    entries: () => titleEntries(get, result.items, origin, serverHeaders),
  };
}
