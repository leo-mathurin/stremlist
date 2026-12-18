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
  localizeDescription,
  localizedTitlesForAccount,
} from "../../services/metadata";
import { onFakeClock } from "../../test/helpers/clock.test-utils";
import {
  findTranslations,
  resetTranslationMemory,
} from "../title-translations";
import {
  movie,
  seedAccount,
  seedList,
} from "../../test/helpers/account.fixture.js";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils.js";
import {
  cinemetaWithoutTitles,
  FakeImdb,
} from "../../test/helpers/imdb.test-utils.js";
import {
  catalogMetasBody,
  configBody,
  createdAccountBody,
  metaBody,
  readJson,
} from "../../test/helpers/json.js";
import { cache } from "../../test/helpers/list-cache.test-utils.js";
import { db, resetRpc } from "../../test/helpers/mock-supabase.js";
import { useMswServer } from "../../test/helpers/msw.test-utils.js";
import { resetR2 } from "../../test/helpers/r2.test-utils.js";

const server = useMswServer();
const background = useBackgroundTasks();
const imdb = new FakeImdb();

const LIST_ID = "6bde5e3d-617f-4912-950a-2f9acf815b7e";
const OTHER_LIST_ID = "0f4ef1b5-0a8c-4a4e-9f1e-3b2c1d0e9a87";

const DUNE = movie("tt15239678", {
  name: "Dune: Part Two",
  description:
    "Paul Atreides unites with Chani and the Fremen.\n\nMore on Trakt: https://trakt.tv/movies/dune-part-two",
});
const ALIEN = movie("tt0078748", {
  name: "Alien",
  description:
    "The crew of a commercial spacecraft encounters a deadly lifeform.",
});

let tmdbCalls: { id: string; language: string | null }[] = [];

function tmdbFind(status = 200) {
  server.use(
    http.get("https://api.themoviedb.org/3/find/:id", ({ params, request }) => {
      const id = String(params.id);
      const language = new URL(request.url).searchParams.get("language");
      tmdbCalls.push({ id, language });
      if (status !== 200) return new HttpResponse("down", { status });
      if (id === DUNE.id && language === "it-IT") {
        return HttpResponse.json({
          movie_results: [
            {
              title: "Dune - Parte due",
              overview: "Paul Atreides si unisce a Chani e ai Fremen.",
            },
          ],
          tv_results: [],
        });
      }
      return HttpResponse.json({ movie_results: [], tv_results: [] });
    }),
  );
}

function seedWithList(
  account: Parameters<typeof seedAccount>[0],
  listId = LIST_ID,
  metas: StremioMeta[] = [DUNE, ALIEN],
) {
  const { id } = seedAccount(account);
  seedList(id, { id: listId, source_ref: "ur12345678" });
  cache.seed(listId, metas);
  return id;
}

async function catalogMetas(accountId: string, listId = LIST_ID) {
  const res = await app.request(
    `/${accountId}/catalog/movie/wl-${listId}-movie.json`,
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
  imdb.watchlists.set("ur12345678", [DUNE, ALIEN]);
  server.use(imdb.handler, cinemetaWithoutTitles);
  resetTranslationMemory();
  vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
  vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("localizeDescription", () => {
  it("preserves New titles prefix and Provider link-back suffix", () => {
    expect(
      localizeDescription(
        "Detected by Stremlist on May 1 in Watchlist.\n\nEnglish plot.\n\nMore on Simkl: https://simkl.com/movies/1",
        "Trama italiana.",
      ),
    ).toBe(
      "Detected by Stremlist on May 1 in Watchlist.\n\nTrama italiana.\n\nMore on Simkl: https://simkl.com/movies/1",
    );
  });

  it("preserves every Provider link-back on a merged list", () => {
    expect(
      localizeDescription(
        "English plot.\n\nMore on Simkl: https://simkl.com/movies/1\n\nMore on Trakt: https://trakt.tv/movies/dune-part-two",
        "Trama italiana.",
      ),
    ).toBe(
      "Trama italiana.\n\nMore on Simkl: https://simkl.com/movies/1\n\nMore on Trakt: https://trakt.tv/movies/dune-part-two",
    );
  });
});

describe("metadata language in Stremio responses", () => {
  it("keeps English metadata by default and never asks TMDB", async () => {
    tmdbFind();
    const accountId = seedWithList({});
    const metas = await catalogMetas(accountId);

    expect(metas[0]).toMatchObject({
      id: DUNE.id,
      name: DUNE.name,
      description: DUNE.description,
    });
    expect(tmdbCalls).toEqual([]);
  });

  it("localizes titles and plot summaries via TMDB, keeps link-back, and falls back to English", async () => {
    tmdbFind();
    const accountId = seedWithList({ metadata_language: "it-IT" });
    const metas = await catalogMetas(accountId);

    expect(metas[0]).toMatchObject({
      id: DUNE.id,
      name: "Dune - Parte due",
      description:
        "Paul Atreides si unisce a Chani e ai Fremen.\n\nMore on Trakt: https://trakt.tv/movies/dune-part-two",
    });
    expect(metas[1]).toMatchObject({
      id: ALIEN.id,
      name: ALIEN.name,
      description: ALIEN.description,
    });
    expect(
      db
        .getTable("title_translations")
        .map(({ language, imdb_id, title, description }) => ({
          language,
          imdb_id,
          title,
          description,
        })),
    ).toEqual(
      expect.arrayContaining([
        {
          language: "it-IT",
          imdb_id: DUNE.id,
          title: "Dune - Parte due",
          description: "Paul Atreides si unisce a Chani e ai Fremen.",
        },
        {
          language: "it-IT",
          imdb_id: ALIEN.id,
          title: null,
          description: null,
        },
      ]),
    );
  });

  it("reuses stored translations instead of asking TMDB again", async () => {
    tmdbFind();
    const accountId = seedWithList({ metadata_language: "it-IT" });
    await catalogMetas(accountId);
    expect(tmdbCalls).toHaveLength(2);

    resetTranslationMemory();
    const metas = await catalogMetas(accountId);
    expect(metas[0]?.name).toBe("Dune - Parte due");
    expect(tmdbCalls).toHaveLength(2);
  });

  it("keeps English metadata while TMDB fails, and stores nothing", async () => {
    vi.spyOn(console, "warn");
    tmdbFind(503);
    const accountId = seedWithList({ metadata_language: "it-IT" });

    const metas = await catalogMetas(accountId);
    expect(metas[0]?.name).toBe(DUNE.name);
    expect(db.getTable("title_translations")).toEqual([]);
    const calls = tmdbCalls.length;
    await catalogMetas(accountId);
    expect(tmdbCalls).toHaveLength(calls);
  });

  it("omits descriptions in catalog and returns null meta when set to Stremio's metadata", async () => {
    tmdbFind();
    const accountId = seedWithList({ metadata_language: "stremio" });

    const metas = await catalogMetas(accountId);
    expect(metas[0]?.name).toBe(DUNE.name);
    expect("description" in (metas[0] ?? {})).toBe(false);
    expect(tmdbCalls).toEqual([]);

    const fromSpy = vi.spyOn(supabase, "from");
    const metaRes = await app.request(
      `/${accountId}/meta/movie/${DUNE.id}.json`,
    );
    expect(await readJson(metaRes, metaBody)).toEqual({ meta: null });
    expect(fromSpy.mock.calls.map(([table]) => String(table))).not.toContain(
      "lists",
    );
  });

  it("localizes the meta route for a chosen language", async () => {
    tmdbFind();
    const accountId = seedWithList({ metadata_language: "it-IT" });

    const metaRes = await app.request(
      `/${accountId}/meta/movie/${DUNE.id}.json`,
    );
    const { meta } = await readJson(metaRes, metaBody);
    expect(meta).toMatchObject({
      id: DUNE.id,
      name: "Dune - Parte due",
      description:
        "Paul Atreides si unisce a Chani e ai Fremen.\n\nMore on Trakt: https://trakt.tv/movies/dune-part-two",
    });
  });

  it("isolates metadata language per Account", async () => {
    tmdbFind();
    const italianAccount = seedWithList({ metadata_language: "it-IT" });
    const englishAccount = seedWithList({}, OTHER_LIST_ID);

    expect((await catalogMetas(italianAccount))[0]?.name).toBe(
      "Dune - Parte due",
    );
    expect((await catalogMetas(englishAccount, OTHER_LIST_ID))[0]?.name).toBe(
      DUNE.name,
    );
  });

  it("matches catalog search against both localized and cached names before pagination", async () => {
    tmdbFind();
    const accountId = seedWithList({ metadata_language: "it-IT" });

    const localizedRes = await app.request(
      `/${accountId}/catalog/movie/wl-${LIST_ID}-movie/search=Parte%20due.json`,
    );
    expect(localizedRes.status).toBe(200);
    const localized = await readJson(localizedRes, catalogMetasBody);
    expect(localized.metas.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: DUNE.id, name: "Dune - Parte due" },
    ]);

    const cachedRes = await app.request(
      `/${accountId}/catalog/movie/wl-${LIST_ID}-movie/search=Part%20Two.json`,
    );
    expect(cachedRes.status).toBe(200);
    const cached = await readJson(cachedRes, catalogMetasBody);
    expect(cached.metas.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: DUNE.id, name: "Dune - Parte due" },
    ]);
  });

  it("populates localized titles beyond the first 100 entries in bounded background batches and searches them", async () => {
    tmdbFind();
    const filler = Array.from({ length: 105 }, (_, index) =>
      movie(`tt${String(1_000_000 + index)}`, {
        name: `Filler ${index}`,
        description: `Plot ${index}`,
      }),
    );
    const accountId = seedWithList({ metadata_language: "it-IT" }, LIST_ID, [
      ...filler,
      DUNE,
    ]);

    await app.request(
      `/${accountId}/catalog/movie/wl-${LIST_ID}-movie/search=Parte%20due.json`,
    );
    await background.settle();

    resetTranslationMemory();
    const callsAfterIndex = tmdbCalls.length;
    const res = await app.request(
      `/${accountId}/catalog/movie/wl-${LIST_ID}-movie/search=Parte%20due.json`,
    );
    expect(res.status).toBe(200);
    const body = await readJson(res, catalogMetasBody);
    expect(body.metas.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: DUNE.id, name: "Dune - Parte due" },
    ]);
    expect(tmdbCalls).toHaveLength(callsAfterIndex);
  });
});

it("reads four cached translation batches at a time and includes the last title in search", async () => {
  const titles = Array.from({ length: 1_001 }, (_, i) =>
    movie(`tt${1_000_000 + i}`),
  );
  let active = 0;
  let peak = 0;
  const sizes: number[] = [];
  server.use(
    http.get(
      "http://supabase.test/rest/v1/title_translations",
      async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const ids = params.get("imdb_id")?.match(/tt\d+/gu) ?? [];
        sizes.push(ids.length);
        peak = Math.max(peak, ++active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        return HttpResponse.json(
          ids.map((id) => ({
            imdb_id: id,
            title: `Titolo ${id}`,
            description: null,
            checked_at: new Date().toISOString(),
          })),
        );
      },
    ),
  );
  const names = await localizedTitlesForAccount([...titles, DUNE, DUNE], {
    metadataLanguage: "it-IT",
  });
  expect(peak).toBe(4);
  expect(sizes).toEqual([200, 200, 200, 200, 200, 2]);
  expect(names.size).toBe(1_002);
  expect(names.get(DUNE.id)).toBe(`Titolo ${DUNE.id}`);
});

it("keeps finished search batches on timeout and hydrates only the chosen result", async () => {
  const titles = Array.from({ length: 401 }, (_, i) =>
    movie(`tt${2_000_000 + i}`),
  );
  const release = Promise.withResolvers<void>();
  const full: string[] = [];
  server.use(
    http.get(
      "http://supabase.test/rest/v1/title_translations",
      async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const ids: string[] = params.get("imdb_id")?.match(/tt\d+/gu) ?? [];
        const details = params.get("select")?.includes("description");
        if (details) full.push(...ids);
        if (ids.includes(titles[400].id)) await release.promise;
        return HttpResponse.json(
          ids.map((id) => ({
            imdb_id: id,
            title: `Étoile ${id}`,
            checked_at: new Date().toISOString(),
            ...(details
              ? { description: "Texte complet", poster_path: "/film.jpg" }
              : {}),
          })),
        );
      },
    ),
  );
  try {
    const first = await findTranslations("fr-FR", titles, {
      budgetMs: 200,
      search: true,
    });
    expect(first.size).toBe(400);
    expect(first.get(titles[399].id)?.title).toBe(`Étoile ${titles[399].id}`);
    expect(full).toEqual([]);
    const display = await findTranslations("fr-FR", [titles[399]], {
      budgetMs: Infinity,
    });
    expect(full).toEqual([titles[399].id]);
    expect(display.get(titles[399].id)).toMatchObject({
      description: "Texte complet",
      posterPath: "/film.jpg",
    });
  } finally {
    release.resolve();
  }
  await background.settle();
  const next = await findTranslations("fr-FR", titles, {
    budgetMs: Infinity,
    search: true,
  });
  expect(next.size).toBe(401);
  expect(tmdbCalls).toHaveLength(0);
});

it("keeps the matched name on page two when full metadata is unavailable", async () => {
  const titles = Array.from({ length: 201 }, (_, i) =>
    movie(`tt${4_000_000 + i}`),
  );
  const accountId = seedWithList(
    { metadata_language: "fr-FR" },
    LIST_ID,
    titles,
  );
  const full: string[] = [];
  server.use(
    http.get(
      "http://supabase.test/rest/v1/title_translations",
      ({ request }) => {
        const params = new URL(request.url).searchParams;
        const ids = params.get("imdb_id")?.match(/tt\d+/gu) ?? [];
        if (params.get("select")?.includes("description")) {
          full.push(...ids);
          return new HttpResponse(null, { status: 400 });
        }
        return HttpResponse.json(
          ids.map((id) => ({
            imdb_id: id,
            title: `Étoile ${id}`,
            checked_at: new Date().toISOString(),
          })),
        );
      },
    ),
    http.get(
      "https://api.themoviedb.org/3/find/:id",
      () => new HttpResponse(null, { status: 400 }),
    ),
  );
  const res = await app.request(
    `/${accountId}/catalog/movie/wl-${LIST_ID}-movie/search=%C3%89toile&skip=100.json`,
  );
  expect(res.status).toBe(200);
  const { metas } = await readJson(res, catalogMetasBody);
  expect(metas).toHaveLength(100);
  expect(full).toEqual(metas.map((m) => m.id));
  expect(metas.every((m) => m.name === `Étoile ${m.id}`)).toBe(true);
});

it("searches all stored titles but only requests two batches of missing translations", async () => {
  tmdbFind();
  const filler = Array.from({ length: 350 }, (_, i) =>
    movie(`tt${1_000_000 + i}`),
  );
  await supabase.from("title_translations").insert({
    language: "it-IT",
    imdb_id: DUNE.id,
    title: "Parte due",
    description: null,
    checked_at: new Date().toISOString(),
  });
  await onFakeClock(async () => {
    const names = await localizedTitlesForAccount([...filler, DUNE], {
      metadataLanguage: "it-IT",
    });
    expect(names.get(DUNE.id)).toBe("Parte due");
    await background.settle();
    expect(tmdbCalls).toHaveLength(200);
    expect(new Set(tmdbCalls.map(({ id }) => id)).size).toBe(200);
  });
});

describe("saving the metadata language", () => {
  beforeEach(() => {
    tmdbFind();
  });

  const list = {
    provider: "imdb",
    sourceRef: "ur12345678",
    sortOption: "added_at-asc",
  };

  async function save(accountId: string, body: Record<string, unknown>) {
    return app.request(`/${accountId}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lists: [list], ...body }),
    });
  }

  async function savedLanguage(accountId: string) {
    const res = await app.request(`/${accountId}/config`);
    return (await readJson(res, configBody)).metadataLanguage;
  }

  it("starts new Accounts on en-US", async () => {
    const res = await app.request("/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lists: [list] }),
    });
    const { accountId } = await readJson(res, createdAccountBody);
    expect(await savedLanguage(accountId)).toBe("en-US");
  });

  it("creates an Account with the chosen language", async () => {
    const res = await app.request("/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lists: [list], metadataLanguage: "it-IT" }),
    });
    const { accountId } = await readJson(res, createdAccountBody);
    expect(await savedLanguage(accountId)).toBe("it-IT");
  });

  it("saves changes and keeps the saved language when omitted", async () => {
    const { id } = seedAccount({});
    expect(await savedLanguage(id)).toBe("en-US");

    expect((await save(id, { metadataLanguage: "it-IT" })).status).toBe(200);
    expect(await savedLanguage(id)).toBe("it-IT");
    expect(db.getTable("accounts")[0].metadata_language).toBe("it-IT");

    expect((await save(id, { rpdbApiKey: "" })).status).toBe(200);
    expect(await savedLanguage(id)).toBe("it-IT");

    expect((await save(id, { metadataLanguage: "stremio" })).status).toBe(200);
    expect(await savedLanguage(id)).toBe("stremio");
  });

  it("refuses an unknown language", async () => {
    const { id } = seedAccount({});
    expect((await save(id, { metadataLanguage: "klingon" })).status).toBe(400);
    expect(await savedLanguage(id)).toBe("en-US");
  });
});
