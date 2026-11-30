import { asImdbId } from "@stremlist/shared/constants";
import type { ConnectionSource } from "@stremlist/shared/providers";
import { BINGERS_CHARTS, staticSource } from "@stremlist/shared/providers";
import { z } from "zod";
import { LruCache } from "../lib/lru";
import { tmdbExternalIdsStrategy } from "../titles/tmdb";
import { OWN_LIST_FRESHNESS_MS, SHARED_LIST_FRESHNESS_MS } from "./freshness";
import {
  HttpError,
  limitersPerUser,
  providerFetch,
  providerFetchJson,
  RateLimiter,
} from "./http";
import { oauthClient, revokeToken } from "./oauth-app";
import { readPages } from "./paging";
import type {
  ActionIntent,
  ActionTarget,
  ConnectionAccess,
  Membership,
  ProviderAdapter,
  ProviderContext,
  SourceEntry,
  SourceSnapshot,
  SourceValidation,
} from "./types";
import {
  ActionRefusedError,
  SourceUnavailableError,
  targetEpisodes,
  UnknownTitleError,
} from "./types";

const API = "https://api.bingers.app/v1";
const BINGERS_RESOURCE = API;
const AUTH = "https://api.bingers.app/auth/oauth2";

const READS_PER_MINUTE = 50;
const READS_PER_HOUR = 900;
const MAX_TRACKED_USERS = 500;

const limitersFor = limitersPerUser(
  () => ({
    minute: new RateLimiter(READS_PER_MINUTE, 60_000),
    hour: new RateLimiter(READS_PER_HOUR, 60 * 60_000),
  }),
  MAX_TRACKED_USERS,
);

const LIBRARY_PAGE_SIZE = 100;
const MAX_LIBRARY_PAGES = 100;
const LIST_PAGE_SIZE = 200;
const MAX_LIST_PAGES = 30;
const LOOKUP_BATCH = 100;
const CHART_SIZE = 100;
const FAVORITES_SIZE = 100;

const BINGERS_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const externalIdsSchema = z
  .object({
    imdb: z.string().nullish(),
    tmdb: z.union([z.string(), z.number()]).nullish(),
    tvdb: z.union([z.string(), z.number()]).nullish(),
  })
  .partial();

const titleSchema = z.object({
  id: z.string(),
  kind: z.string().nullish(),
  title: z.string().nullish(),
  original_title: z.string().nullish(),
  year: z.number().nullish(),
  runtime_minutes: z.number().nullish(),
  ids: externalIdsSchema.nullish(),
});
type BingersTitle = z.infer<typeof titleSchema>;

const libraryRowSchema = titleSchema.extend({
  status: z.string().nullish(),
  favorite: z.boolean().nullish(),
  hidden: z.boolean().nullish(),
  followed_at: z.string().nullish(),
  last_watched_at: z.string().nullish(),
  progress: z
    .object({ furthest: z.object({}).passthrough().nullish() })
    .passthrough()
    .nullish(),
});
type LibraryRow = z.infer<typeof libraryRowSchema>;

const libraryPageSchema = z.object({
  items: z.array(z.unknown()).nullish(),
  next_cursor: z.string().nullish(),
});

const listItemSchema = titleSchema.extend({
  position: z.number().nullish(),
  added_at: z.string().nullish(),
});

const listPageSchema = z.object({
  list: z.object({ name: z.string().nullish() }).passthrough().nullish(),
  items: z.array(z.unknown()).nullish(),
  next_cursor: z.string().nullish(),
});

const listSummarySchema = z
  .object({
    id: z.string(),
    name: z.string().nullish(),
  })
  .passthrough();

const itemsSchema = z.object({ items: z.array(z.unknown()).nullish() });

const meSchema = z
  .object({
    handle: z.string().nullish(),
    user: z.object({ handle: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();

const actionResultSchema = z.object({
  status: z.string().nullish(),
  message: z.string().nullish(),
});
const actionResultsSchema = z.object({
  results: z.array(actionResultSchema).nullish(),
});

const checkSchema = z.object({
  items: z
    .array(
      z
        .object({
          status: z.string().nullish(),
          last_watched_at: z.string().nullish(),
          furthest: z.object({}).passthrough().nullish(),
        })
        .passthrough(),
    )
    .nullish(),
});

const errorSchema = z
  .object({
    error: z
      .object({ code: z.string().nullish(), message: z.string().nullish() })
      .partial()
      .nullish(),
  })
  .partial();

function rowsOf<T>(raw: unknown[] | null | undefined, schema: z.ZodType<T>) {
  return (raw ?? []).flatMap((row) => {
    const parsed = schema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

function errorCode(error: HttpError) {
  try {
    const parsed = errorSchema.safeParse(JSON.parse(error.body));
    if (!parsed.success) return { code: "", message: "" };
    return {
      code: parsed.data.error?.code ?? "",
      message: parsed.data.error?.message ?? "",
    };
  } catch {
    return { code: "", message: error.body.slice(0, 200) };
  }
}

function sourceError(error: unknown) {
  if (!(error instanceof HttpError)) return error;
  const { code, message } = errorCode(error);
  const detail = message || code || String(error.status);
  if (error.status === 401) {
    return new SourceUnavailableError(
      "needs_connection",
      `Bingers refused the Connection: ${detail}`,
    );
  }
  if (error.status === 403) {
    return code === "insufficient_scope"
      ? new SourceUnavailableError(
          "needs_connection",
          `Bingers needs a new Connection: ${detail}`,
        )
      : new SourceUnavailableError(
          "premium_only",
          `Bingers opens its API only to paid plans: ${detail}`,
        );
  }
  if (error.status === 404) {
    return new SourceUnavailableError(
      "not_found",
      `Bingers list not found: ${detail}`,
    );
  }
  return error;
}

interface RequestOptions {
  method?: "GET" | "POST";
  params?: Record<string, string>;
  body?: unknown;
}

async function bingersCall(
  connection: ConnectionAccess,
  path: string,
  options: RequestOptions = {},
) {
  const token = await connection.getAccessToken();
  const limiters = limitersFor(connection);
  await limiters.hour.acquire();
  try {
    const { data } = await providerFetchJson(`${API}${path}`, {
      method: options.method ?? "GET",
      query: options.params,
      headers: { Accept: "application/json" },
      bearer: token,
      json: options.body,
      limiter: limiters.minute,
    });
    return data;
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      await connection.reportRefused();
    }
    throw error;
  }
}

async function bingersRead(
  connection: ConnectionAccess,
  path: string,
  params?: Record<string, string>,
) {
  try {
    return await bingersCall(connection, path, { params });
  } catch (error) {
    throw sourceError(error);
  }
}

interface TitleIds {
  imdb: string | null;
  tmdb: number | null;
}

const idCache = new LruCache<string, TitleIds>({
  maxEntries: 50_000,
  ttlMs: 24 * 60 * 60_000,
});

function idsOf(title: BingersTitle) {
  const tmdb = Number(title.ids?.tmdb);
  const ids: TitleIds = {
    imdb: asImdbId(title.ids?.imdb) ?? null,
    tmdb: Number.isInteger(tmdb) && tmdb > 0 ? tmdb : null,
  };
  return ids;
}

async function lookupIds(
  connection: ConnectionAccess,
  titles: readonly BingersTitle[],
) {
  const found = new Map<string, TitleIds>();
  const missing = new Set<string>();
  for (const title of titles) {
    if (title.ids) {
      const ids = idsOf(title);
      found.set(title.id, ids);
      idCache.set(title.id, ids);
      continue;
    }
    const cached = idCache.get(title.id);
    if (cached) found.set(title.id, cached);
    else if (BINGERS_ID.test(title.id)) missing.add(title.id);
  }
  const queue = [...missing];
  for (let start = 0; start < queue.length; start += LOOKUP_BATCH) {
    const batch = queue.slice(start, start + LOOKUP_BATCH);
    const data = itemsSchema.parse(
      await bingersRead(connection, "/titles", { ids: batch.join(",") }),
    );
    for (const title of rowsOf(data.items, titleSchema)) {
      const ids = idsOf(title);
      found.set(title.id, ids);
      idCache.set(title.id, ids);
    }
  }
  return found;
}

function typeOf(title: BingersTitle) {
  if (title.kind === "movie") return "movie";
  if (title.kind === "show") return "series";
  return null;
}

function toEntry(
  title: BingersTitle,
  ids: TitleIds | undefined,
  addedAt?: string | null,
) {
  const type = typeOf(title);
  if (!type) return null;
  const entry: SourceEntry = { type };
  if (ids?.imdb) entry.imdbId = ids.imdb;
  if (ids?.tmdb) entry.externalIds = { tmdb: { id: ids.tmdb, type } };
  if (title.title) entry.title = title.title;
  if (title.original_title) entry.originalTitle = title.original_title;
  if (typeof title.year === "number") entry.year = title.year;
  if (
    type === "movie" &&
    typeof title.runtime_minutes === "number" &&
    title.runtime_minutes > 0
  ) {
    entry.runtimeMinutes = title.runtime_minutes;
  }
  if (addedAt && Number.isFinite(Date.parse(addedAt))) entry.addedAt = addedAt;
  return entry;
}

async function toEntries<T extends BingersTitle>(
  connection: ConnectionAccess,
  titles: readonly T[],
  dateOf: (title: T) => string | null | undefined = () => null,
) {
  const ids = await lookupIds(connection, titles);
  return titles.flatMap((title) => {
    const entry = toEntry(title, ids.get(title.id), dateOf(title));
    return entry ? [entry] : [];
  });
}

interface Library {
  rows: LibraryRow[];
  complete: boolean;
  ids: Map<string, TitleIds>;
}

const libraryReads = new LruCache<string, Promise<Library>>({
  maxEntries: 500,
  ttlMs: 60_000,
});

function libraryKey(connection: ConnectionAccess) {
  return `${connection.accountId}|${connection.authorization}`;
}

async function readLibraryPages(connection: ConnectionAccess) {
  const { items, complete } = await readPages({
    maxPages: MAX_LIBRARY_PAGES,
    first: null as string | null,
    async page(cursor) {
      const data = libraryPageSchema.parse(
        await bingersRead(connection, "/library", {
          filter: "all",
          limit: String(LIBRARY_PAGE_SIZE),
          ...(cursor ? { cursor } : {}),
        }),
      );
      return {
        items: rowsOf(data.items, libraryRowSchema),
        next: data.next_cursor || null,
      };
    },
  });
  const ids = await lookupIds(connection, items);
  return { rows: items, complete, ids } satisfies Library;
}

function readLibrary(connection: ConnectionAccess) {
  const key = libraryKey(connection);
  const cached = libraryReads.get(key);
  if (cached) return cached;
  const read = readLibraryPages(connection);
  libraryReads.set(key, read, { ttlMs: Number.POSITIVE_INFINITY });
  read.then(
    () => {
      if (libraryReads.get(key) === read) libraryReads.set(key, read);
    },
    () => {
      if (libraryReads.get(key) === read) libraryReads.delete(key);
    },
  );
  return read;
}

const ACTIVE_SHOW = new Set([
  "watch_next",
  "collecting_dust",
  "caught_up",
  "upcoming",
  "progress_pending",
]);

const UNSTARTED_SHOW = new Set([
  "not_started",
  "watch_next",
  "collecting_dust",
  "upcoming",
  "progress_pending",
]);

function waiting(
  kind: string | null | undefined,
  status: string | null | undefined,
  started: boolean,
) {
  return kind === "movie"
    ? status === "to_watch" || status === "upcoming"
    : !started && UNSTARTED_SHOW.has(status ?? "");
}

type RowTest = (row: LibraryRow) => boolean;

const onWatchlist: RowTest = (row) =>
  !row.hidden &&
  waiting(
    row.kind,
    row.status,
    !!row.progress?.furthest || !!row.last_watched_at,
  );

const isWatched: RowTest = (row) =>
  row.kind === "movie"
    ? row.status === "watched"
    : !!row.progress?.furthest ||
      row.status === "completed" ||
      row.status === "caught_up";

interface LibrarySource {
  test: RowTest;
  date: (row: LibraryRow) => string | null | undefined;
}

const followed = (row: LibraryRow) => row.followed_at;
const lastWatched = (row: LibraryRow) => row.last_watched_at ?? row.followed_at;

const LIBRARY_SOURCES = {
  "me/watchlist": { test: onWatchlist, date: followed },
  "me/watch-next": {
    test: (row) =>
      !row.hidden &&
      row.kind === "show" &&
      (row.status === "watch_next" || row.status === "collecting_dust"),
    date: lastWatched,
  },
  "me/watching": {
    test: (row) =>
      !row.hidden && row.kind === "show" && ACTIVE_SHOW.has(row.status ?? ""),
    date: lastWatched,
  },
  "me/upcoming": {
    test: (row) => !row.hidden && row.status === "upcoming",
    date: followed,
  },
  "me/watch-later": {
    test: (row) => row.status === "watch_later",
    date: followed,
  },
  "me/stopped": { test: (row) => row.status === "stopped", date: lastWatched },
  "me/completed": {
    test: (row) => row.kind === "show" && row.status === "completed",
    date: lastWatched,
  },
  "me/watched": {
    test: (row) => row.kind === "movie" && row.status === "watched",
    date: lastWatched,
  },
  "me/history": {
    test: (row) => !!row.last_watched_at,
    date: (row) => row.last_watched_at,
  },
  "me/library": { test: () => true, date: followed },
} satisfies Record<string, LibrarySource>;

function time(at: string | null | undefined) {
  const parsed = at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function oldestFirst(
  rows: LibraryRow[],
  date: (row: LibraryRow) => string | null | undefined,
) {
  return rows
    .map((row, index) => ({ row, index, at: time(date(row)) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1))
    .map(({ row }) => row);
}

async function readLibrarySource(
  connection: ConnectionAccess,
  source: LibrarySource,
) {
  const library = await readLibrary(connection);
  const rows = oldestFirst(library.rows.filter(source.test), source.date);
  return {
    entries: rows.flatMap((row) => {
      const entry = toEntry(row, library.ids.get(row.id), source.date(row));
      return entry ? [entry] : [];
    }),
    complete: library.complete,
  } satisfies SourceSnapshot;
}

async function readFavorites(connection: ConnectionAccess) {
  const data = itemsSchema.parse(
    await bingersRead(connection, "/favorites", {
      limit: String(FAVORITES_SIZE),
    }),
  );
  const ordered = rowsOf(data.items, libraryRowSchema);
  if (ordered.length < FAVORITES_SIZE) {
    return {
      entries: await toEntries(connection, ordered),
      complete: true,
    } satisfies SourceSnapshot;
  }
  const library = await readLibrary(connection);
  const seen = new Set(ordered.map((row) => row.id));
  const rest = library.rows.filter((row) => row.favorite && !seen.has(row.id));
  return {
    entries: await toEntries(connection, [...ordered, ...rest]),
    complete: library.complete,
  } satisfies SourceSnapshot;
}

async function readList(connection: ConnectionAccess, id: string) {
  const { items, complete } = await readPages({
    maxPages: MAX_LIST_PAGES,
    first: null as string | null,
    async page(cursor) {
      const data = listPageSchema.parse(
        await bingersRead(connection, `/lists/${encodeURIComponent(id)}`, {
          limit: String(LIST_PAGE_SIZE),
          ...(cursor ? { cursor } : {}),
        }),
      );
      return {
        items: rowsOf(data.items, listItemSchema),
        next: data.next_cursor || null,
      };
    },
  });
  return {
    entries: await toEntries(connection, items, (item) => item.added_at),
    complete,
  } satisfies SourceSnapshot;
}

async function readChart(
  connection: ConnectionAccess,
  chart: (typeof BINGERS_CHARTS)[number],
) {
  const data = itemsSchema.parse(
    await bingersRead(connection, "/trending", {
      kind: chart.kind,
      list: chart.list,
      limit: String(CHART_SIZE),
    }),
  );
  return {
    entries: await toEntries(connection, rowsOf(data.items, titleSchema)),
    complete: true,
  } satisfies SourceSnapshot;
}

type ParsedRef =
  | { kind: "library"; source: LibrarySource }
  | { kind: "favorites" }
  | { kind: "list"; id: string }
  | { kind: "chart"; chart: (typeof BINGERS_CHARTS)[number] };

function parseRef(ref: string) {
  const library = Object.entries(LIBRARY_SOURCES).find(
    ([known]) => known === ref,
  )?.[1];
  if (library) return { kind: "library", source: library } satisfies ParsedRef;
  if (ref === "me/favorites") return { kind: "favorites" } satisfies ParsedRef;
  const list = /^me\/lists\/([^/]+)$/.exec(ref);
  if (list && BINGERS_ID.test(list[1])) {
    return { kind: "list", id: list[1].toLowerCase() } satisfies ParsedRef;
  }
  const chart = BINGERS_CHARTS.find((known) => known.ref === ref);
  if (chart) return { kind: "chart", chart } satisfies ParsedRef;
  return null;
}

function requireConnection(ctx: ProviderContext) {
  if (!ctx.connection) {
    throw new SourceUnavailableError(
      "needs_connection",
      "Bingers lists need a Connection",
    );
  }
  return ctx.connection;
}

async function fetchSource(ref: string, ctx: ProviderContext) {
  const parsed = parseRef(ref);
  if (!parsed) {
    throw new SourceUnavailableError("not_found", `Unknown Bingers ref ${ref}`);
  }
  const connection = requireConnection(ctx);
  switch (parsed.kind) {
    case "library":
      return readLibrarySource(connection, parsed.source);
    case "favorites":
      return readFavorites(connection);
    case "list":
      return readList(connection, parsed.id);
    case "chart":
      return readChart(connection, parsed.chart);
  }
}

async function validateSource(ref: string, ctx: ProviderContext) {
  const parsed = parseRef(ref);
  if (!parsed) {
    return { ok: false, reason: "not_found" } satisfies SourceValidation;
  }
  if (!ctx.connection) {
    return { ok: false, reason: "needs_connection" } satisfies SourceValidation;
  }
  if (parsed.kind === "list") {
    const data = listPageSchema.parse(
      await bingersRead(ctx.connection, `/lists/${parsed.id}`, { limit: "1" }),
    );
    return {
      ok: true,
      ref: `me/lists/${parsed.id}`,
      suggestedTitle: data.list?.name?.trim() || "Bingers list",
      defaultDisplayMode: "split",
    } satisfies SourceValidation;
  }
  await bingersRead(ctx.connection, "/me");
  const known = staticSource("bingers", ref);
  return {
    ok: true,
    ref,
    suggestedTitle: `Bingers ${known?.label ?? "list"}`,
    defaultDisplayMode: known?.defaultDisplayMode ?? "split",
  } satisfies SourceValidation;
}

async function listConnectionSources(connection: ConnectionAccess) {
  const raw = await bingersRead(connection, "/lists");
  const rows = Array.isArray(raw)
    ? raw
    : z
        .object({
          lists: z.array(z.unknown()).nullish(),
          items: z.array(z.unknown()).nullish(),
        })
        .parse(raw);
  const lists = rowsOf(
    Array.isArray(rows) ? rows : (rows.lists ?? rows.items),
    listSummarySchema,
  );
  return lists.flatMap((list) =>
    BINGERS_ID.test(list.id)
      ? [
          {
            ref: `me/lists/${list.id.toLowerCase()}`,
            kind: "list",
            label: list.name?.trim() || "Bingers list",
            defaultDisplayMode: "split",
          } satisfies ConnectionSource,
        ]
      : [],
  );
}

function forgetLibrary(connection: ConnectionAccess) {
  libraryReads.delete(libraryKey(connection));
}

async function getMembership(connection: ConnectionAccess) {
  const library = await readLibrary(connection);
  const imdbOf = (row: LibraryRow) => library.ids.get(row.id)?.imdb ?? null;
  const pick = (test: RowTest) => [
    ...new Set(
      library.rows.filter(test).flatMap((row) => {
        const imdb = imdbOf(row);
        return imdb ? [imdb] : [];
      }),
    ),
  ];
  return {
    watchlist: pick(onWatchlist),
    watched: pick(isWatched),
    watchedEpisodes: [],
    ratings: {},
  } satisfies Membership;
}

function checkResults(data: unknown, target: ActionTarget) {
  const { results } = actionResultsSchema.parse(data);
  for (const result of results ?? []) {
    if (result.status === "unresolved") {
      throw new UnknownTitleError("bingers", target.imdbId);
    }
    if (result.status === "error") {
      throw new Error(
        `Bingers refused the Action: ${result.message ?? "no message"}`,
      );
    }
  }
}

function titleRef(target: ActionTarget) {
  return `imdb:${target.type === "movie" ? "movie" : "show"}:${target.imdbId}`;
}

async function statusOf(connection: ConnectionAccess, target: ActionTarget) {
  const data = checkSchema.parse(
    await bingersCall(connection, "/library/check", {
      params: { titles: titleRef(target) },
    }),
  );
  const item = data.items?.[0];
  const status = item?.status ?? null;
  if (!status || status === "unknown") {
    throw new UnknownTitleError("bingers", target.imdbId);
  }
  if (status === "not_in_library") return null;
  return { status, started: !!item?.furthest || !!item?.last_watched_at };
}

function chunks<T>(items: T[], size = 100) {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    out.push(items.slice(start, start + size));
  }
  return out;
}

const REFUSALS = new Map([
  ["watched", "you watched this movie"],
  ["stopped", "you stopped this show"],
  ["watch_later", "this show is in your Watch Later list"],
  ["completed", "you finished this show"],
]);

async function performWatchlist(
  connection: ConnectionAccess,
  intent: Extract<ActionIntent, { kind: "watchlist" }>,
  target: ActionTarget,
) {
  const followed = await statusOf(connection, target);
  const onList =
    !!followed &&
    waiting(
      target.type === "movie" ? "movie" : "show",
      followed.status,
      followed.started,
    );
  if (intent.add) {
    if (followed && !onList && !intent.preserveExistingStatus) {
      const reason =
        REFUSALS.get(followed.status) ??
        (followed.started
          ? "you started this show"
          : "it is already in your Bingers library");
      throw new ActionRefusedError(
        "bingers",
        `Bingers did not add it to your watchlist, because ${reason}.`,
      );
    }
    if (followed) return;
  } else {
    // WARNING: unfollow also deletes the Title's watch history on Bingers.
    if (!onList) return;
  }
  checkResults(
    await bingersCall(connection, "/library/actions", {
      method: "POST",
      body: {
        actions: [
          {
            action: intent.add ? "follow" : "unfollow",
            title: titleRef(target),
          },
        ],
      },
    }),
    target,
  );
}

async function performWatched(
  connection: ConnectionAccess,
  intent: Extract<ActionIntent, { kind: "watched" }>,
  target: ActionTarget,
) {
  const title = titleRef(target);
  const episodes = target.type === "series" ? targetEpisodes(target) : [];
  const items =
    episodes.length > 0
      ? episodes.map(({ season, episode }) => ({ title, season, episode }))
      : [{ title }];
  for (const batch of chunks(items)) {
    if (intent.add) {
      const watchedAt = intent.watchedAt;
      checkResults(
        await bingersCall(connection, "/scrobble", {
          method: "POST",
          body: {
            items: batch.map((item) =>
              watchedAt ? { ...item, watched_at: watchedAt } : item,
            ),
          },
        }),
        target,
      );
    } else {
      checkResults(
        await bingersCall(connection, "/library/actions", {
          method: "POST",
          body: {
            actions: batch.map((item) => ({ action: "unwatch", ...item })),
          },
        }),
        target,
      );
    }
  }
}

async function perform(
  connection: ConnectionAccess,
  intent: ActionIntent,
  target: ActionTarget,
) {
  try {
    if (intent.kind === "watchlist") {
      await performWatchlist(connection, intent, target);
    } else if (intent.kind === "watched") {
      await performWatched(connection, intent, target);
    } else {
      throw new Error("Bingers ratings are not supported");
    }
  } finally {
    forgetLibrary(connection);
  }
}

const client = oauthClient("BINGERS");

async function fetchUsername(token: string) {
  const response = await providerFetch(`${API}/me`, {
    headers: { Accept: "application/json" },
    bearer: token,
  });
  if (!response.ok) return null;
  const me = meSchema.safeParse(await response.json().catch(() => null));
  if (!me.success) return null;
  return me.data.handle ?? me.data.user?.handle ?? null;
}

/**
 * Bingers: a TV show and movie tracker with no public API. Every Source list
 * reads through the user's Connection (OAuth 2.1 with PKCE, a public client
 * identified by its client metadata document, see routes/oauth.ts), on the
 * user's own quota. The API is open to the Legend and Icon plans only.
 */
export const bingersProvider: ProviderAdapter = {
  id: "bingers",
  freshnessMs: OWN_LIST_FRESHNESS_MS,

  freshnessFor(ref) {
    return ref.startsWith("me/charts/")
      ? SHARED_LIST_FRESHNESS_MS
      : OWN_LIST_FRESHNESS_MS;
  },
  validateSource,
  fetchSource,
  listConnectionSources,

  resolutionKey(entry) {
    const tmdb = entry.externalIds?.tmdb;
    if (!tmdb) return null;
    return {
      namespace: tmdb.type === "movie" ? "bingers-movie" : "bingers-show",
      externalId: String(tmdb.id),
    };
  },
  resolverStrategies: [tmdbExternalIdsStrategy],

  actions: {
    kinds: ["watchlist", "watched"],
    getMembership,
    perform,
    affectedSources(intent) {
      switch (intent.kind) {
        case "watchlist":
          return [
            "me/watchlist",
            "me/watch-next",
            "me/watching",
            "me/upcoming",
            "me/library",
          ];
        case "watched":
          return [
            "me/watchlist",
            "me/watch-next",
            "me/watching",
            "me/upcoming",
            "me/completed",
            "me/watched",
            "me/history",
            "me/library",
          ];
        case "rating":
          return [];
      }
    },
  },

  oauth: {
    authorizeUrl: `${AUTH}/authorize`,
    tokenUrl: `${AUTH}/token`,
    ...client,
    scopes: ["library:read", "library:write", "offline_access", "profile"],
    extraParams: { resource: BINGERS_RESOURCE },
    revoke: (accessToken, refreshToken) =>
      revokeToken(`${AUTH}/revoke`, refreshToken ?? accessToken, client),
    fetchUsername,
  },
};
