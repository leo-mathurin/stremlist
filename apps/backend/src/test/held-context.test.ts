import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import type { MetadataLanguage } from "@stremlist/shared/metadata-language";
import type { PosterSource } from "@stremlist/shared/poster";
import type { ProviderId } from "@stremlist/shared/providers";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import { randomUUID } from "node:crypto";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { encryptSecret } from "../lib/crypto";
import {
  completeOAuthBody,
  movie,
  seedAccount,
  seedConnection,
  seedList,
  seedOAuthState,
} from "./helpers/account.fixture";
import { useBackgroundTasks } from "./helpers/background.test-utils";
import { cinemetaWithoutTitles, FakeImdb } from "./helpers/imdb.test-utils";
import {
  metaBody,
  catalogMetasBody,
  readJson,
  streamsBody,
  stremioManifest,
} from "./helpers/json";
import { cache } from "./helpers/list-cache.test-utils";
import {
  callRpc,
  db,
  resetRpc,
  rpcCallsOf,
  rpcHandlers,
} from "./helpers/mock-supabase";
import { useMswServer } from "./helpers/msw.test-utils";
import { r2Objects, resetR2 } from "./helpers/r2.test-utils";
import { rpcError } from "./helpers/supabase/rpc";
import { FakeTrakt, useTraktApp } from "./helpers/trakt.test-utils";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();

/** The longest time that another instance may show old data after a save. */
const HOLD_MS = 1_500;
const RPC = "stremio_account_context";
const WATCHLIST = "me/watchlist";
const FAVORITES = "me/favorites";
const TOKEN_URL = "https://auth.trakt.tv/oauth/token";

const SHAWSHANK = movie("tt0111161", { name: "Shawshank", genres: ["Drama"] });
const GODFATHER = movie("tt0068646", { name: "Godfather", genres: ["Crime"] });
const ALIEN = movie("tt0078748", { name: "Alien", genres: ["Horror"] });

/** One running backend: its own module graph, so its own memory. */
async function startInstance() {
  vi.resetModules();
  const { default: app } = await import("../index");
  const { forgetAccountContextCache } =
    await import("../services/account-context");
  const { forgetMemoryCache } = await import("../services/list-cache");
  const { clearPublicSourceReads } =
    await import("../services/public-source-reads");
  return {
    app,
    /** As after an eviction: the next catalog comes from R2. */
    forgetCatalogs: () => {
      forgetMemoryCache();
      clearPublicSourceReads();
    },
    forgetContexts: forgetAccountContextCache,
  };
}
type Instance = Awaited<ReturnType<typeof startInstance>>;

let saving: Instance;
let other: Instance;
let accountId = "";
let clock = Date.parse("2026-12-26T12:00:00.000Z");

interface SavedList {
  id?: string;
  provider: ProviderId;
  sourceRef: string;
  catalogTitle?: string;
  sortOption: string;
  displayMode?: "movie" | "split";
  catalogSettings?: CatalogSettings;
  mergedSources?: { provider: ProviderId; sourceRef: string }[];
}
interface Config {
  lists: SavedList[];
  rpdbApiKey?: string;
  posterSource?: PosterSource;
  metadataLanguage?: MetadataLanguage;
  catalogNamePrefix?: boolean;
  actions?: { enabled: boolean; providers: ProviderId[] };
  newTitles?: { enabled: boolean };
}

const contextReads = () => rpcCallsOf(RPC).length;
const providerCalls = () => trakt.requests.length + imdb.requests.length;

function traktList(overrides: Partial<SavedList> = {}) {
  return {
    id: randomUUID(),
    provider: "trakt",
    sourceRef: WATCHLIST,
    sortOption: "added_at-asc",
    displayMode: "movie",
    ...overrides,
  } satisfies SavedList;
}

function traktPath(sourceRef: string) {
  return `/users/${sourceRef}`;
}

function serve(sourceRef: string, metas: StremioMeta[]) {
  for (const meta of metas) imdb.titles.set(meta.id, meta);
  trakt.serve(traktPath(sourceRef), metas);
}

/** An Account with these Lists, as saved a while ago. */
function setUp(
  lists: (SavedList & { id: string })[],
  overrides: Parameters<typeof seedAccount>[0] = {},
  connected = true,
) {
  accountId = seedAccount(overrides).id;
  if (connected) seedConnection(accountId, "trakt");
  lists.forEach((list, position) => {
    seedList(accountId, {
      id: list.id,
      provider: list.provider,
      source_ref: list.sourceRef,
      catalog_title: list.catalogTitle ?? "",
      sort_option: list.sortOption,
      display_mode: list.displayMode,
      catalog_settings: { ...list.catalogSettings },
      merged_sources: (list.mergedSources ?? []).map((source) => ({
        provider: source.provider,
        source_ref: source.sourceRef,
      })),
      position,
    });
  });
}

async function catalog(from: Instance, listId: string, id = `wl-${listId}`) {
  const res = await from.app.request(
    `/${accountId}/catalog/movie/${id}-movie.json`,
  );
  const { metas } = await readJson(res, catalogMetasBody);
  return {
    status: res.status,
    ids: metas.map((meta) => meta.id),
    names: metas.map((meta) => meta.name),
    posters: metas.map((meta) => meta.poster),
    cdn: res.headers.get("Vercel-CDN-Cache-Control"),
  };
}

async function title(from: Instance, id: string) {
  const res = await from.app.request(`/${accountId}/meta/movie/${id}.json`);
  const { meta } = await readJson(res, metaBody);
  return {
    name: meta?.name ?? null,
    poster: meta?.poster ?? null,
    cdn: res.headers.get("Vercel-CDN-Cache-Control"),
  };
}

async function manifest(from: Instance) {
  return readJson(
    await from.app.request(`/${accountId}/manifest.json`),
    stremioManifest,
  );
}

async function streams(from: Instance) {
  const res = await from.app.request(
    `/${accountId}/stream/movie/${SHAWSHANK.id}.json`,
  );
  return (await readJson(res, streamsBody)).streams;
}

/**
 * Loads a catalog and a title on both instances until their Catalogs are
 * fresh, then proves that the other instance holds the context: it answers
 * both again without a context read.
 */
async function warm(listId: string, titleId: string) {
  for (const instance of [saving, other]) {
    await catalog(instance, listId);
    await background.settle();
    await title(instance, titleId);
  }
  vi.setSystemTime((clock += 2_000));
  await catalog(saving, listId);
  await catalog(other, listId);
  vi.setSystemTime((clock += 100));
  const reads = contextReads();
  await catalog(other, listId);
  await title(other, titleId);
  expect(contextReads()).toBe(reads);
}

/** Runs `change` through the instance that the browser reached, 0.5 s later. */
async function after(change: () => Response | Promise<Response>) {
  vi.setSystemTime((clock += 500));
  const res = await change();
  expect(res.status, await res.clone().text()).toBe(200);
}

function save(config: Config) {
  return saving.app.request(`/${accountId}/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config),
  });
}

function disconnect() {
  return saving.app.request(`/${accountId}/connections/trakt`, {
    method: "DELETE",
  });
}

function connectAs(username: string) {
  server.use(
    http.post(TOKEN_URL, () =>
      HttpResponse.json({ access_token: `token-${username}` }),
    ),
  );
  trakt.reply("/users/settings", { user: { username } });
  seedOAuthState(accountId);
  return saving.app.request("/connections/trakt/complete", completeOAuthBody());
}

function holdIsOver() {
  vi.setSystemTime((clock += HOLD_MS + 100));
}

function storedKeys(listId: string) {
  return [...r2Objects.keys()].filter(
    (key) => key.includes(listId) && key.includes("/generations/"),
  );
}

beforeAll(async () => {
  saving = await startInstance();
  other = await startInstance();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock += 24 * 60 * 60_000;
  vi.setSystemTime(clock);
  useTraktApp();
  vi.stubEnv("TRAKT_CLIENT_SECRET", "secret");
  vi.stubEnv("TMDB_API_KEY", "tmdb-key");
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  imdb.reset();
  trakt.reset();
  for (const instance of [saving, other]) {
    instance.forgetCatalogs();
    instance.forgetContexts();
  }
  server.use(
    http.post("https://auth.trakt.tv/oauth/revoke", () =>
      HttpResponse.json({}),
    ),
    imdb.handler,
    trakt.handler,
    cinemetaWithoutTitles,
  );
  serve(WATCHLIST, [SHAWSHANK, GODFATHER]);
  serve(FAVORITES, [ALIEN]);
});

afterEach(async () => {
  await background.settle();
  vi.unstubAllEnvs();
});

/**
 * Each change is saved through one instance within the hold of the other. The
 * saving instance must be right at once. The other one may answer with a fresh
 * cached Catalog of the old settings until the hold is over, and nothing else.
 */
describe.each([
  ["with its Catalogs in memory", false],
  ["with its Catalogs only in R2", true],
])("a save on another instance, %s", (_label, evicted) => {
  const evict = () => {
    if (evicted) other.forgetCatalogs();
  };

  it("adds a list", async () => {
    const list = traktList();
    const added = traktList({ sourceRef: FAVORITES });
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);

    await after(() => save({ lists: [list, { ...added, id: undefined }] }));
    const addedId = String(db.getTable("lists")[1].id);
    evict();
    await background.settle();
    for (const instance of [other, saving]) {
      expect((await title(instance, ALIEN.id)).name).toBe(ALIEN.name);
      expect((await catalog(instance, addedId)).ids).toEqual([ALIEN.id]);
    }
    holdIsOver();
    expect((await catalog(other, addedId)).ids).toEqual([ALIEN.id]);
  });

  it("removes a list, and never reads or stores it again", async () => {
    const list = traktList();
    const kept = traktList({ sourceRef: FAVORITES });
    setUp([list, kept]);
    await warm(list.id, SHAWSHANK.id);
    await catalog(saving, kept.id);
    await background.settle();

    await after(() => save({ lists: [kept] }));
    await background.settle();
    expect(storedKeys(list.id)).toEqual([]);
    const calls = providerCalls();
    evict();
    const atOnce = await catalog(other, list.id);
    expect(atOnce.ids).toEqual(evicted ? [] : [SHAWSHANK.id, GODFATHER.id]);
    expect((await catalog(saving, list.id)).ids).toEqual([]);
    expect((await title(saving, SHAWSHANK.id)).name).toBeNull();

    holdIsOver();
    expect((await catalog(other, list.id)).ids).toEqual([]);
    expect((await title(other, SHAWSHANK.id)).name).toBeNull();
    vi.setSystemTime((clock += 10_000));
    expect((await catalog(other, list.id)).ids).toEqual([]);
    await background.settle();
    expect(providerCalls()).toBe(calls);
    expect(storedKeys(list.id)).toEqual([]);
  });

  it("changes the source, and keeps the new Catalog in R2", async () => {
    const list = traktList();
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);

    await after(() => save({ lists: [{ ...list, sourceRef: FAVORITES }] }));
    await background.settle();
    evict();
    const atOnce = await catalog(other, list.id);
    await background.settle();
    expect(atOnce.ids).toEqual(
      evicted ? [ALIEN.id] : [SHAWSHANK.id, GODFATHER.id],
    );
    expect(cache.get(list.id)?.source).toBe(`trakt:${FAVORITES}`);
    expect((await catalog(saving, list.id)).ids).toEqual([ALIEN.id]);

    holdIsOver();
    expect((await catalog(other, list.id)).ids).toEqual([ALIEN.id]);
    await background.settle();
    expect(cache.get(list.id)?.source).toBe(`trakt:${FAVORITES}`);
  });

  it.each(["adds", "removes"] as const)("%s a merged source", async (kind) => {
    const single = traktList();
    const merged = {
      ...single,
      mergedSources: [{ provider: "trakt" as const, sourceRef: FAVORITES }],
    };
    const both = [ALIEN.id, GODFATHER.id, SHAWSHANK.id];
    const one = [GODFATHER.id, SHAWSHANK.id];
    const [before, next] =
      kind === "adds" ? [single, merged] : [merged, single];
    const expected = kind === "adds" ? both : one;
    setUp([before]);
    await warm(single.id, SHAWSHANK.id);

    await after(() =>
      save({ lists: [{ ...next, mergedSources: next.mergedSources ?? [] }] }),
    );
    await background.settle();
    const stored = storedKeys(single.id).sort();
    evict();
    const atOnce = await catalog(other, single.id);
    if (evicted) expect(atOnce.ids.toSorted()).toEqual(expected.toSorted());
    expect((await catalog(saving, single.id)).ids.toSorted()).toEqual(
      expected.toSorted(),
    );

    holdIsOver();
    expect((await catalog(other, single.id)).ids.toSorted()).toEqual(
      expected.toSorted(),
    );
    await background.settle();
    expect(storedKeys(single.id).sort()).toEqual(stored);
  });

  it("reorders, renames and prefixes in the manifest at once", async () => {
    const first = traktList({ catalogTitle: "First" });
    const second = traktList({ sourceRef: FAVORITES, catalogTitle: "Second" });
    setUp([first, second], { catalog_name_prefix: true });
    await warm(first.id, SHAWSHANK.id);

    await after(() =>
      save({
        lists: [{ ...second, catalogTitle: "Renamed" }, first],
        catalogNamePrefix: false,
      }),
    );
    evict();
    for (const instance of [other, saving]) {
      const { catalogs } = await manifest(instance);
      expect(catalogs.map(({ id }) => id)).toEqual([
        `wl-${second.id}-movie`,
        `wl-${first.id}-movie`,
      ]);
      expect(catalogs[0].name).toContain("Renamed");
      expect(catalogs[0].name).not.toContain("Stremlist");
    }
  });

  it.each<[string, Partial<SavedList>, string[]]>([
    ["sort", { sortOption: "title-desc" }, [SHAWSHANK.id, GODFATHER.id]],
    [
      "filters",
      { catalogSettings: { genres: ["Crime"] } as CatalogSettings },
      [GODFATHER.id],
    ],
  ])("changes the %s", async (_kind, change, expected) => {
    const list = traktList({ sortOption: "title-asc" });
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);
    expect((await catalog(other, list.id)).ids).toEqual([
      GODFATHER.id,
      SHAWSHANK.id,
    ]);

    await after(() => save({ lists: [{ ...list, ...change }] }));
    evict();
    await catalog(other, list.id);
    expect((await catalog(saving, list.id)).ids).toEqual(expected);
    holdIsOver();
    expect((await catalog(other, list.id)).ids).toEqual(expected);
  });

  it("turns hidden watched titles on, then off at once", async () => {
    const list = traktList();
    const hiding = {
      ...list,
      catalogSettings: { hideWatched: ["trakt"] } as CatalogSettings,
    };
    setUp([list]);
    trakt.reply("/sync/watched/movies", [
      { movie: { title: SHAWSHANK.name, ids: { imdb: SHAWSHANK.id } } },
    ]);
    trakt.reply("/sync/watched/shows", []);
    trakt.reply("/users/me/watched/movies", [
      { movie: { title: SHAWSHANK.name, ids: { imdb: SHAWSHANK.id } } },
    ]);
    trakt.reply("/users/me/watched/shows", []);
    await warm(list.id, SHAWSHANK.id);

    await after(() => save({ lists: [hiding] }));
    evict();
    await catalog(other, list.id);
    expect((await catalog(saving, list.id)).ids).toEqual([GODFATHER.id]);
    holdIsOver();
    expect((await catalog(other, list.id)).ids).toEqual([GODFATHER.id]);

    await after(() => save({ lists: [{ ...list, catalogSettings: {} }] }));
    for (const instance of [other, saving]) {
      expect((await catalog(instance, list.id)).ids).toEqual([
        SHAWSHANK.id,
        GODFATHER.id,
      ]);
    }
  });

  it.each<[MetadataLanguage, MetadataLanguage]>([
    ["en-US", "fr-FR"],
    ["stremio", "fr-FR"],
    ["fr-FR", "stremio"],
  ])("changes the language from %s to %s", async (from, to) => {
    const list = traktList();
    setUp([list], { metadata_language: from });
    for (const { id, name } of [SHAWSHANK, GODFATHER]) {
      db.insert("title_translations", {
        language: "fr-FR",
        imdb_id: id,
        title: `${name} (fr)`,
        description: null,
        poster_path: null,
        checked_at: new Date().toISOString(),
      });
    }
    const nameIn = { "en-US": "Shawshank", "fr-FR": "Shawshank (fr)" };
    const page = (language: MetadataLanguage) =>
      language === "fr-FR" ? nameIn["fr-FR"] : nameIn["en-US"];
    const detail = (language: MetadataLanguage) =>
      language === "stremio" ? null : page(language);
    await warm(list.id, SHAWSHANK.id);

    await after(() => save({ lists: [list], metadataLanguage: to }));
    evict();
    const atOnce = await title(other, SHAWSHANK.id);
    expect([detail(from), detail(to)]).toContain(atOnce.name);
    expect(atOnce.cdn).toBeNull();
    expect((await catalog(other, list.id)).cdn).toBeNull();
    expect((await title(saving, SHAWSHANK.id)).name).toBe(detail(to));
    expect((await catalog(saving, list.id)).names[0]).toBe(page(to));

    holdIsOver();
    expect((await catalog(other, list.id)).names[0]).toBe(page(to));
    holdIsOver();
    expect((await title(other, SHAWSHANK.id)).name).toBe(detail(to));
  });

  it.each([
    ["added", undefined, "rpdb-new"],
    ["removed", "rpdb-old", undefined],
  ])("shows other posters when the RPDB key is %s", async (_k, old, key) => {
    const list = traktList();
    setUp([list], {
      rpdb_api_key: old ?? null,
      poster_source: old ? "rpdb" : "imdb",
    });
    await warm(list.id, SHAWSHANK.id);

    await after(() =>
      save({
        lists: [list],
        rpdbApiKey: key ?? "",
        posterSource: key ? "rpdb" : "imdb",
      }),
    );
    evict();
    await catalog(other, list.id);
    const expectNew = async (instance: Instance) => {
      const shown = [
        ...(await catalog(instance, list.id)).posters,
        (await title(instance, SHAWSHANK.id)).poster,
      ].join(" ");
      if (key) expect(shown).toContain(key);
      else expect(shown).not.toContain("rpdb-old");
    };
    await expectNew(saving);
    holdIsOver();
    await expectNew(other);
  });

  it("turns New titles on and off, both at once", async () => {
    const list = traktList();
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);
    serve(WATCHLIST, [SHAWSHANK, GODFATHER, ALIEN]);
    vi.setSystemTime((clock += 31 * 60_000));
    await catalog(saving, list.id);
    await background.settle();
    await warm(list.id, SHAWSHANK.id);
    const newTitles = (from: Instance) => catalog(from, "", "new-titles");

    await after(() => save({ lists: [list], newTitles: { enabled: true } }));
    evict();
    for (const instance of [other, saving]) {
      expect((await newTitles(instance)).ids).toEqual([ALIEN.id]);
    }

    await after(() => save({ lists: [list], newTitles: { enabled: false } }));
    for (const instance of [other, saving]) {
      expect((await newTitles(instance)).ids).toEqual([]);
    }
  });

  it("connects a Provider", async () => {
    const list = traktList();
    setUp([list], {}, false);
    for (const instance of [saving, other]) {
      expect((await catalog(instance, list.id)).ids).toEqual([
        "stremlist:unavailable:needs_connection",
      ]);
    }

    await after(() => connectAs("leo"));
    await background.settle();
    evict();
    for (const instance of [other, saving]) {
      const shown = await catalog(instance, list.id);
      expect(shown.ids).toEqual([SHAWSHANK.id, GODFATHER.id]);
      expect(shown.cdn).toBeNull();
    }
  });

  it("disconnects a Provider, and never reads or stores its list again", async () => {
    const list = traktList();
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);

    await after(disconnect);
    await background.settle();
    const calls = providerCalls();
    const card = ["stremlist:unavailable:needs_connection"];
    evict();
    const atOnce = await catalog(other, list.id);
    expect(atOnce.ids).toEqual(evicted ? card : [SHAWSHANK.id, GODFATHER.id]);
    expect(atOnce.cdn).toBeNull();
    expect((await title(other, SHAWSHANK.id)).cdn).toBeNull();
    expect((await catalog(saving, list.id)).ids).toEqual(card);
    expect((await title(saving, SHAWSHANK.id)).name).toBeNull();

    for (const wait of [HOLD_MS + 100, 10_000]) {
      vi.setSystemTime((clock += wait));
      expect((await catalog(other, list.id)).ids).toEqual(card);
      expect((await title(other, SHAWSHANK.id)).name).toBeNull();
    }
    await background.settle();
    expect(providerCalls()).toBe(calls);
    expect(storedKeys(list.id)).toEqual([]);
  });

  it("reconnects as another user", async () => {
    const list = traktList();
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);
    serve(WATCHLIST, [ALIEN]);

    await after(() => connectAs("someone-else"));
    await background.settle();
    evict();
    const atOnce = await catalog(other, list.id);
    if (evicted) expect(atOnce.ids).toEqual([ALIEN.id]);
    expect((await catalog(saving, list.id)).ids).toEqual([ALIEN.id]);
    expect((await title(saving, SHAWSHANK.id)).name).toBeNull();

    holdIsOver();
    expect((await catalog(other, list.id)).ids).toEqual([ALIEN.id]);
    expect((await title(other, SHAWSHANK.id)).name).toBeNull();
    await background.settle();
    expect(cache.get(list.id)?.data.metas.map(({ id }) => id)).toEqual([
      ALIEN.id,
    ]);
  });

  it("turns Actions on and off in the manifest and the streams at once", async () => {
    const list = traktList();
    setUp([list]);
    trakt.failOthers(500);
    await warm(list.id, SHAWSHANK.id);

    for (const enabled of [true, false]) {
      await after(() =>
        save({ lists: [list], actions: { enabled, providers: ["trakt"] } }),
      );
      evict();
      for (const instance of [other, saving]) {
        const { resources } = await manifest(instance);
        expect(JSON.stringify(resources).includes("stream")).toBe(enabled);
        expect((await streams(instance)).length > 0).toBe(enabled);
      }
    }
  });

  it("turns watch tracking on and off in the manifest and the streams at once", async () => {
    const list = traktList();
    setUp([list]);
    server.use(
      http.post("https://api.strem.io/api/:method", () =>
        HttpResponse.json({ result: [] }),
      ),
    );
    rpcHandlers.set("configure_watch_activity", () => ({
      data: null,
      error: null,
    }));
    db.insert("stremio_connections", {
      account_id: accountId,
      auth_key: encryptSecret("stremio-key"),
      email: null,
    });
    await warm(list.id, SHAWSHANK.id);

    for (const tracked of [true, false]) {
      await after(() =>
        saving.app.request(`/${accountId}/watch-tracking`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            destinations: tracked ? ["trakt"] : [],
            consent: true,
          }),
        }),
      );
      evict();
      for (const instance of [other, saving]) {
        const { resources } = await manifest(instance);
        expect(JSON.stringify(resources).includes("stream")).toBe(tracked);
        const before = rpcCallsOf("watch_context").length;
        await streams(instance);
        await background.settle();
        expect(rpcCallsOf("watch_context").length > before).toBe(tracked);
      }
    }
  });

  it("shows the result of an Action that removes a title", async () => {
    const list = traktList();
    setUp([list], { actions_enabled: true, action_providers: ["trakt"] });
    trakt.reply(
      "/sync/watchlist/remove",
      { deleted: { movies: 1 }, not_found: { movies: [], shows: [] } },
      200,
      "POST",
    );
    trakt.failOthers(500);
    await warm(list.id, SHAWSHANK.id);
    serve(WATCHLIST, [GODFATHER]);

    await after(() =>
      saving.app.request(
        `/${accountId}/actions/watchlist/remove/movie/${SHAWSHANK.id}`,
      ),
    );
    evict();
    const atOnce = await catalog(other, list.id);
    if (evicted) expect(atOnce.ids).toEqual([GODFATHER.id]);
    expect((await catalog(saving, list.id)).ids).toEqual([GODFATHER.id]);
  });
});

describe("the hold", () => {
  it("counts from the start of a slow context read", async () => {
    const list = traktList({ sortOption: "title-asc" });
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);
    vi.setSystemTime((clock += 2_000));

    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    rpcHandlers.set(RPC, async (args) => {
      rpcHandlers.delete(RPC);
      const old = await callRpc(RPC, args);
      started.resolve();
      await answer.promise;
      return old;
    });
    const slow = catalog(other, list.id);
    await started.promise;
    db.getTable("lists")[0].sort_option = "title-desc";
    vi.setSystemTime((clock += 1_000));
    answer.resolve();
    expect((await slow).ids).toEqual([GODFATHER.id, SHAWSHANK.id]);

    vi.setSystemTime((clock += HOLD_MS - 1_000));
    expect((await catalog(other, list.id)).ids).toEqual([
      SHAWSHANK.id,
      GODFATHER.id,
    ]);
  });

  it("reads an expired list again after one context read, without a retry", async () => {
    const list = traktList();
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);
    cache.markStale(list.id);
    other.forgetCatalogs();
    serve(WATCHLIST, [ALIEN]);
    const reads = contextReads();

    expect((await catalog(other, list.id)).ids).toEqual([ALIEN.id]);
    expect(contextReads()).toBe(reads + 1);
  });

  it("does not ask IMDb about an expired list that was removed", async () => {
    const list = traktList();
    const removed = {
      ...traktList(),
      provider: "imdb" as const,
      sourceRef: "ls1234567",
    };
    imdb.lists.set(removed.sourceRef, [ALIEN]);
    setUp([list, removed]);
    await warm(removed.id, ALIEN.id);
    vi.setSystemTime((clock += 60 * 60_000));
    await catalog(other, list.id);
    await background.settle();
    vi.setSystemTime((clock += 100));
    const asked = imdb.requests.length;

    await after(() => save({ lists: [list] }));
    await background.settle();
    expect((await catalog(other, removed.id)).ids).toEqual([]);
    await background.settle();
    expect(imdb.requests.slice(asked)).toEqual([]);
    expect(storedKeys(removed.id)).toEqual([]);
  });

  it("answers 500 when it cannot confirm the context of an expired list", async () => {
    const list = traktList();
    setUp([list]);
    await warm(list.id, SHAWSHANK.id);
    cache.markStale(list.id);
    other.forgetCatalogs();
    const calls = providerCalls();
    rpcHandlers.set(RPC, () => rpcError("db timeout"));

    expect(await catalog(other, list.id)).toMatchObject({
      status: 500,
      ids: [],
    });
    expect(providerCalls()).toBe(calls);
  });
});
