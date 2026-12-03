import { z } from "zod";
import { limitersPerUser, providerFetch, RateLimiter } from "../http";
import { readPages } from "../paging";
import { ConnectionExpiredError, SourceUnavailableError } from "../types";
import type { ConnectionAccess, SourceEntry } from "../types";
import { grantHeaders } from "./auth";

export const DISCOVER = "https://discover.provider.plex.tv";
export const PAGE_SIZE = 100;
export const MAX_PAGES = 100;
const pace = limitersPerUser(() => new RateLimiter(120, 60_000));

export function plexReader(connection: ConnectionAccess) {
  return async (
    url: string,
    options: {
      query?: Record<string, string>;
      timeoutMs?: number;
      json?: unknown;
      serverHeaders?: Record<string, string>;
    } = {},
  ) => {
    const { serverHeaders, ...params } = options;
    const response = await providerFetch(url, {
      method: options.json ? "POST" : "GET",
      headers: serverHeaders ?? grantHeaders(await connection.getAccessToken()),
      redirect: "error",
      limiter: pace(connection),
      ...params,
    });
    if (response.status === 401 && !serverHeaders) {
      await connection.reportRefused();
      throw new ConnectionExpiredError("plex");
    }
    if (response.status === 403 || response.status === 401)
      throw new SourceUnavailableError("private", "Plex denied this list");
    if (response.status === 404)
      throw new SourceUnavailableError(
        "not_found",
        "Plex could not find this list",
      );
    if (!response.ok)
      throw new SourceUnavailableError(
        "unavailable",
        "Plex returned HTTP " + response.status,
      );
    const data: unknown = await response.json();
    return data;
  };
}

export type Reader = ReturnType<typeof plexReader>;

/** Discovery can still offer other shelves when a server or Community is offline. */
export async function availableSources<T>(request: Promise<T[]>) {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ConnectionExpiredError) throw error;
    return [];
  }
}

const metadata = z.object({
  ratingKey: z.string(),
  type: z.string(),
  title: z.string().optional(),
  year: z.number().optional(),
  grandparentRatingKey: z.string().optional(),
  parentRatingKey: z.string().optional(),
  grandparentGuid: z.string().optional(),
  parentGuid: z.string().optional(),
  Guid: z.array(z.object({ id: z.string() })).optional(),
  playlistType: z.string().optional(),
});
export type Metadata = z.infer<typeof metadata>;

const container = z.object({
  MediaContainer: z.object({
    offset: z.number().optional(),
    size: z.number().int().nonnegative(),
    totalSize: z.number().int().nonnegative().optional(),
    Metadata: z.array(metadata).optional(),
  }),
});

/** Enforce the advertised limit even when Plex ignores the requested page size. */
export async function readPlexPages<T, C>(
  options: Parameters<typeof readPages<T, C>>[0],
) {
  const maxItems = PAGE_SIZE * MAX_PAGES;
  let truncated = false;
  const result = await readPages({
    ...options,
    maxItems,
    async page(cursor, count) {
      const page = await options.page(cursor, count);
      const remaining = maxItems - count;
      if (page.items.length <= remaining) return page;
      truncated = true;
      return { items: page.items.slice(0, remaining), next: null };
    },
  });
  return { items: result.items, complete: result.complete && !truncated };
}

export async function mediaPages(
  get: Reader,
  url: string,
  serverHeaders?: Record<string, string>,
  maxPages = MAX_PAGES,
) {
  let total: number | undefined;
  const result = await readPlexPages({
    first: 0,
    maxPages,
    async page(offset) {
      const data = await get(url, {
        serverHeaders,
        query: {
          "X-Plex-Container-Start": String(offset),
          "X-Plex-Container-Size": String(PAGE_SIZE),
          includeGuids: "1",
        },
      });
      const page = container.parse(data).MediaContainer;
      total ??= page.totalSize;
      const items = page.Metadata ?? [];
      if (
        (total !== undefined && total !== page.totalSize) ||
        (page.offset ?? offset) !== offset ||
        page.size !== items.length ||
        (!items.length && offset < (page.totalSize ?? 0))
      )
        throw new SourceUnavailableError(
          "unavailable",
          "Plex returned an inconsistent page",
        );
      const end = offset + items.length;
      return {
        items,
        next: (
          page.totalSize === undefined
            ? items.length === PAGE_SIZE
            : end < page.totalSize
        )
          ? end
          : null,
      };
    },
  });
  return result;
}

export async function metadataById(
  get: Reader,
  ids: string[],
  origin = DISCOVER,
  serverHeaders?: Record<string, string>,
) {
  const found = new Map<string, Metadata>();
  async function readBatch(chunk: string[]) {
    try {
      const data = await get(
        origin + "/library/metadata/" + chunk.map(encodeURIComponent).join(","),
        {
          serverHeaders,
          query: {
            includeGuids: "1",
            "X-Plex-Container-Size": String(chunk.length),
          },
        },
      );
      const page = container.parse(data).MediaContainer;
      const items = page.Metadata ?? [];
      if (
        page.size !== items.length ||
        (page.totalSize ?? page.size) > page.size
      )
        throw new SourceUnavailableError(
          "unavailable",
          "Plex returned incomplete title metadata",
        );
      for (const item of items) found.set(item.ratingKey, item);
    } catch (error) {
      if (
        !(
          error instanceof SourceUnavailableError &&
          error.reason === "not_found"
        )
      )
        throw error;
      if (chunk.length > 1) {
        const middle = Math.ceil(chunk.length / 2);
        await readBatch(chunk.slice(0, middle));
        await readBatch(chunk.slice(middle));
      }
    }
  }
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 50) {
    await readBatch(unique.slice(i, i + 50));
  }
  return found;
}

function seriesKey(row: Metadata, local: boolean) {
  if (row.type !== "season" && row.type !== "episode") return;
  if (local)
    return row.type === "season"
      ? row.parentRatingKey
      : row.grandparentRatingKey;
  const guid = row.type === "season" ? row.parentGuid : row.grandparentGuid;
  return guid?.match(/^plex:\/\/show\/([a-f0-9]{24})$/i)?.[1];
}

export async function titleEntries(
  get: Reader,
  rows: Metadata[],
  origin = DISCOVER,
  serverHeaders?: Record<string, string>,
) {
  const parents = rows.map((row) => seriesKey(row, !!serverHeaders));
  const series = await metadataById(
    get,
    parents.filter((k): k is string => !!k),
    origin,
    serverHeaders,
  );
  const seen = new Set<string>();
  const entries: SourceEntry[] = [];
  for (const [i, row] of rows.entries()) {
    const key = parents[i];
    const title = key ? series.get(key) : row;
    if (!title || (title.type !== "movie" && title.type !== "show")) continue;
    const type = title.type === "movie" ? "movie" : "series";
    const ids = title.Guid?.map((g) => g.id) ?? [];
    const imdbId = ids.find((id) => /^imdb:\/\/tt\d+$/.test(id))?.slice(7);
    const tmdb = Number(ids.find((id) => /^tmdb:\/\/\d+$/.test(id))?.slice(7));
    const identity =
      type + "/" + (imdbId || (tmdb ? "tmdb/" + tmdb : title.ratingKey));
    if (seen.has(identity)) continue;
    seen.add(identity);
    entries.push({
      imdbId,
      type,
      title: title.title,
      year: title.year,
      ...(tmdb && { externalIds: { tmdb: { type, id: tmdb } } }),
    });
  }
  return entries;
}
