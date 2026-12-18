import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import app from "../../index.js";
import { supabase } from "../../lib/supabase.js";
import {
  movie,
  seedAccount,
  seedList,
} from "../../test/helpers/account.fixture.js";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils.js";
import { untilSettled } from "../../test/helpers/clock.test-utils.js";
import {
  cinemetaWithoutTitles,
  FakeImdb,
} from "../../test/helpers/imdb.test-utils.js";
import { catalogMetasBody, readJson } from "../../test/helpers/json.js";
import { cache } from "../../test/helpers/list-cache.test-utils.js";
import { db, resetRpc } from "../../test/helpers/mock-supabase.js";
import { useMswServer } from "../../test/helpers/msw.test-utils.js";
import { resetR2 } from "../../test/helpers/r2.test-utils.js";
import { FakeTitleCacheWorker } from "../../test/helpers/title-cache.test-utils.js";
import {
  readStoredTranslations,
  resetTitleCacheStore,
  writeStoredTranslations,
} from "../title-cache-store";
import { findPosters, resetPosterMemory } from "../title-posters";
import {
  findTranslations,
  resetTranslationMemory,
} from "../title-translations";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();
const worker = new FakeTitleCacheWorker();

const LIST_ID = "6bde5e3d-617f-4912-950a-2f9acf815b7e";
const IMDB_DUNE_POSTER = "https://m.media-amazon.com/images/M/dune.jpg";
const DUNE = movie("tt15239678", {
  name: "Dune: Part Two",
  description: "Paul Atreides unites with Chani and the Fremen.",
  poster: IMDB_DUNE_POSTER,
});
const ALIEN = movie("tt0078748", {
  name: "Alien",
  description: "A commercial spacecraft crew encounters a deadly lifeform.",
  poster: "https://m.media-amazon.com/images/M/alien.jpg",
});

let tmdbCalls: { id: string; language: string | null }[] = [];

function tmdbAnswer(status = 200) {
  server.use(
    http.get("https://api.themoviedb.org/3/find/:id", ({ params, request }) => {
      const id = String(params.id);
      const language = new URL(request.url).searchParams.get("language");
      tmdbCalls.push({ id, language });
      if (status !== 200) return new HttpResponse("down", { status });
      if (id === DUNE.id) {
        return HttpResponse.json({
          movie_results: [
            {
              title:
                language === "it-IT" ? "Dune - Parte due" : "Dune: Part Two",
              overview:
                language === "it-IT"
                  ? "Paul Atreides si unisce a Chani e ai Fremen."
                  : "English overview.",
              poster_path: "/dune-tmdb.jpg",
            },
          ],
          tv_results: [],
        });
      }
      return HttpResponse.json({ movie_results: [], tv_results: [] });
    }),
  );
}

function enableWorker() {
  vi.stubEnv("TITLE_CACHE_URL", worker.baseUrl);
  vi.stubEnv("TITLE_CACHE_TOKEN", worker.token);
}

function seedWithList(
  account: Parameters<typeof seedAccount>[0],
  metas: StremioMeta[] = [DUNE, ALIEN],
) {
  const { id } = seedAccount(account);
  seedList(id, { id: LIST_ID, source_ref: "ur12345678" });
  cache.seed(LIST_ID, metas);
  return id;
}

async function catalogMetas(accountId: string) {
  const res = await app.request(
    `/${accountId}/catalog/movie/wl-${LIST_ID}-movie.json`,
  );
  expect(res.status).toBe(200);
  const { metas } = await readJson(res, catalogMetasBody);
  return metas;
}

beforeEach(() => {
  tmdbCalls = [];
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  imdb.reset();
  worker.reset();
  imdb.watchlists.set("ur12345678", [DUNE, ALIEN]);
  server.use(imdb.handler, cinemetaWithoutTitles, ...worker.handlers);
  resetTranslationMemory();
  resetPosterMemory();
  vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
  vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
  vi.stubEnv("TITLE_CACHE_URL", "");
  vi.stubEnv("TITLE_CACHE_TOKEN", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("title-cache store adapter", () => {
  it("uses Supabase and never calls the Worker when the flag is unset", async () => {
    tmdbAnswer();
    const accountId = seedWithList({
      metadata_language: "it-IT",
      poster_source: "tmdb",
    });

    const metas = await catalogMetas(accountId);
    expect(metas[0]).toMatchObject({
      id: DUNE.id,
      name: "Dune - Parte due",
      poster: "https://image.tmdb.org/t/p/w500/dune-tmdb.jpg",
    });
    expect(worker.requests).toEqual([]);
    expect(db.getTable("title_translations")).toHaveLength(2);
    expect(db.getTable("title_posters")).toHaveLength(2);
  });

  it("reads and writes translations and posters via the Worker and never touches Supabase tables when enabled", async () => {
    enableWorker();
    tmdbAnswer();
    const fromSpy = vi.spyOn(supabase, "from");
    const accountId = seedWithList({
      metadata_language: "it-IT",
      poster_source: "tmdb",
    });

    const first = await catalogMetas(accountId);
    expect(first[0]).toMatchObject({
      id: DUNE.id,
      name: "Dune - Parte due",
      description: "Paul Atreides si unisce a Chani e ai Fremen.",
      poster: "https://image.tmdb.org/t/p/w500/dune-tmdb.jpg",
    });
    expect(first[1]).toMatchObject({
      id: ALIEN.id,
      name: ALIEN.name,
      poster: ALIEN.poster,
    });

    expect(db.getTable("title_translations")).toEqual([]);
    expect(db.getTable("title_posters")).toEqual([]);
    const touchedTables = fromSpy.mock.calls.map(([table]) => String(table));
    expect(touchedTables).not.toContain("title_translations");
    expect(touchedTables).not.toContain("title_posters");

    expect(worker.translations.get(`it-IT:${DUNE.id}`)).toMatchObject({
      title: "Dune - Parte due",
      description: "Paul Atreides si unisce a Chani e ai Fremen.",
    });
    expect(worker.posters.get(`tmdb:${DUNE.id}`)).toMatchObject({
      poster: "/dune-tmdb.jpg",
    });
    expect(
      worker.requests.every(
        (req) => req.authorization === `Bearer ${worker.token}`,
      ),
    ).toBe(true);

    const callsAfterPopulate = tmdbCalls.length;
    resetTranslationMemory();
    resetPosterMemory();

    const second = await catalogMetas(accountId);
    expect(second[0]).toMatchObject({
      id: DUNE.id,
      name: "Dune - Parte due",
      poster: "https://image.tmdb.org/t/p/w500/dune-tmdb.jpg",
    });
    expect(tmdbCalls).toHaveLength(callsAfterPopulate);
  });

  it("fails open on Worker 503, falls back to English and IMDb when TMDB is unavailable, and pauses Worker calls for 60s", async () => {
    enableWorker();
    tmdbAnswer(503);
    worker.status = 503;
    vi.spyOn(console, "warn");
    vi.useFakeTimers({ now: Date.now() });

    const accountId = seedWithList({
      metadata_language: "it-IT",
      poster_source: "tmdb",
    });

    const first = await catalogMetas(accountId);
    expect(first[0]).toMatchObject({
      id: DUNE.id,
      name: DUNE.name,
      description: DUNE.description,
      poster: IMDB_DUNE_POSTER,
    });
    expect(db.getTable("title_translations")).toEqual([]);
    expect(db.getTable("title_posters")).toEqual([]);
    const requestsDuringOutage = worker.requests.length;
    expect(requestsDuringOutage).toBeGreaterThan(0);

    await catalogMetas(accountId);
    expect(worker.requests).toHaveLength(requestsDuringOutage);

    worker.status = null;
    worker.seedTranslation({
      language: "it-IT",
      imdb_id: DUNE.id,
      title: "Dune - Parte due",
      description: "Trama italiana.",
      checked_at: new Date().toISOString(),
    });
    worker.seedPoster({
      source: "tmdb",
      imdb_id: DUNE.id,
      poster: "/dune-tmdb.jpg",
      checked_at: new Date().toISOString(),
    });

    vi.advanceTimersByTime(60_000);
    const recovered = await catalogMetas(accountId);
    expect(recovered[0]).toMatchObject({
      id: DUNE.id,
      name: "Dune - Parte due",
      description: "Trama italiana.",
      poster: "https://image.tmdb.org/t/p/w500/dune-tmdb.jpg",
    });
    expect(worker.requests.length).toBeGreaterThan(requestsDuringOutage);
  });

  it("keeps reading from the Worker when writes fail, and does not pause on a 400", async () => {
    enableWorker();
    vi.spyOn(console, "warn");
    vi.spyOn(console, "error");
    worker.seedTranslation({
      language: "it-IT",
      imdb_id: DUNE.id,
      title: "Dune - Parte due",
      description: null,
      checked_at: new Date().toISOString(),
    });
    const row = {
      imdb_id: ALIEN.id,
      title: "Alien",
      description: null,
      checked_at: new Date().toISOString(),
    };
    const paths = () => worker.requests.map((request) => request.path);

    worker.putStatus = 503;
    await writeStoredTranslations("it-IT", [row]);
    await writeStoredTranslations("it-IT", [row]);
    expect(paths()).toEqual(["/translations/put"]);
    const rows = await readStoredTranslations("it-IT", [DUNE.id]);
    expect(rows.map((stored) => stored.title)).toEqual(["Dune - Parte due"]);
    expect(paths()).toEqual(["/translations/put", "/translations/get"]);

    resetTitleCacheStore();
    worker.requests.length = 0;
    worker.putStatus = 400;
    await writeStoredTranslations("it-IT", [row]);
    await writeStoredTranslations("it-IT", [row]);
    expect(paths()).toEqual(["/translations/put", "/translations/put"]);
  });

  it("fails open on Worker 429 and pauses Worker calls for 60s", async () => {
    enableWorker();
    tmdbAnswer(503);
    worker.status = 429;
    vi.spyOn(console, "warn");
    vi.useFakeTimers({ now: Date.now() });

    const accountId = seedWithList({
      metadata_language: "it-IT",
      poster_source: "tmdb",
    });

    const first = await catalogMetas(accountId);
    expect(first[0]).toMatchObject({
      id: DUNE.id,
      name: DUNE.name,
      poster: IMDB_DUNE_POSTER,
    });
    const requestsAfter429 = worker.requests.length;
    expect(requestsAfter429).toBeGreaterThan(0);

    await findTranslations("it-IT", [{ id: DUNE.id, type: "movie" }], {
      budgetMs: 2_000,
    });
    await findPosters("tmdb", [{ id: DUNE.id, type: "movie" }], {
      budgetMs: 2_000,
      size: "stremio",
    });
    expect(worker.requests).toHaveLength(requestsAfter429);

    worker.status = null;
    worker.seedTranslation({
      language: "it-IT",
      imdb_id: DUNE.id,
      title: "Dune - Parte due",
      description: null,
      checked_at: new Date().toISOString(),
    });
    vi.advanceTimersByTime(60_000);

    const translations = await findTranslations(
      "it-IT",
      [{ id: DUNE.id, type: "movie" }],
      { budgetMs: 2_000 },
    );
    expect(translations.get(DUNE.id)?.title).toBe("Dune - Parte due");
  });

  it("aborts slow Worker requests at 1.5s, stays inside the 2s catalog budget, falls back to English/IMDb, and pauses Worker calls for 60s", async () => {
    enableWorker();
    tmdbAnswer(503);
    vi.spyOn(console, "warn");
    vi.useFakeTimers({ now: Date.now() });

    let abortedSignals = 0;
    worker.before = (_path, request) =>
      new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => {
          abortedSignals += 1;
          resolve();
        });
      });

    const accountId = seedWithList({
      metadata_language: "it-IT",
      poster_source: "tmdb",
    });

    const started = Date.now();
    const metas = await untilSettled(catalogMetas(accountId));
    const elapsed = Date.now() - started;
    await untilSettled(background.settle());

    expect(elapsed).toBe(1_500);
    expect(abortedSignals).toBeGreaterThan(0);
    expect(metas[0]).toMatchObject({
      id: DUNE.id,
      name: DUNE.name,
      description: DUNE.description,
      poster: IMDB_DUNE_POSTER,
    });

    const requestsAfterTimeout = worker.requests.length;
    await findTranslations("it-IT", [{ id: ALIEN.id, type: "movie" }], {
      budgetMs: 2_000,
    });
    await findPosters("tmdb", [{ id: ALIEN.id, type: "movie" }], {
      budgetMs: 2_000,
      size: "stremio",
    });
    expect(worker.requests).toHaveLength(requestsAfterTimeout);
  });
});
