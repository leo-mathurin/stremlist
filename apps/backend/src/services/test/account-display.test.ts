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
import { supabase } from "../../lib/supabase";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import {
  db,
  resetRpc,
  postgrestRequests,
} from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { resetPosterMemory } from "../../titles/title-posters";
import { resetTranslationMemory } from "../../titles/title-translations";
import { withAccountDisplay } from "../metadata";

const server = useMswServer();
const background = useBackgroundTasks();

function meta(id: string, extra: Partial<StremioMeta> = {}) {
  return {
    id,
    name: `Name ${id}`,
    poster: `https://m.media-amazon.com/images/M/${id}._V1_SX300.jpg`,
    posterShape: "poster",
    type: "movie",
    genres: [],
    description: `Detected by Stremlist on 1 Dec\n\nPlot ${id}\n\nMore on IMDb: https://imdb.com/${id}`,
    ...extra,
  } satisfies StremioMeta;
}

const page = [
  meta("tt0000001"),
  meta("tt0000002"),
  meta("stremlist:unavailable:private", { poster: null }),
  meta("tt0000003", { background: "https://example.com/own.jpg" }),
];

interface TmdbTitle {
  poster?: string;
  title?: string;
  plot?: string;
}

const TMDB = new Map<string, TmdbTitle>([
  ["tt0000001", { poster: "/one.jpg", title: "Nom un", plot: "Intrigue un" }],
  ["tt0000002", { plot: "Intrigue deux" }],
  ["tt0000003", { poster: "/three.jpg", title: "Nom trois" }],
]);

function answerTmdb(before?: (language: string | null) => Promise<void>) {
  server.use(
    http.get(
      "https://api.themoviedb.org/3/find/:id",
      async ({ params, request }) => {
        const language = new URL(request.url).searchParams.get("language");
        await before?.(language);
        const found = TMDB.get(String(params.id));
        return HttpResponse.json({
          movie_results: found
            ? [
                {
                  poster_path: found.poster ?? null,
                  title: found.title ?? null,
                  overview: found.plot ?? null,
                },
              ]
            : [],
          tv_results: [],
        });
      },
    ),
  );
}

function forgetLookups() {
  db.reset();
  resetRpc();
  resetPosterMemory();
  resetTranslationMemory();
}

beforeEach(() => {
  forgetLookups();
  vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("withAccountDisplay", () => {
  it.each(["en-US", "fr-FR"] as const)(
    "serves stale TMDB artwork while renewing it once for %s",
    async (metadataLanguage) => {
      const settings = {
        posterSource: "tmdb" as const,
        metadataLanguage,
        rpdbApiKey: null,
      };
      const cached = {
        imdb_id: page[0].id,
        checked_at: new Date(Date.now() - 31 * 86400000).toISOString(),
      };
      if (metadataLanguage === "fr-FR") {
        await supabase.from("title_translations").insert({
          ...cached,
          language: metadataLanguage,
          poster_path: "/old.jpg",
          title: "Ancien",
          description: null,
        });
      } else {
        await supabase.from("title_posters").insert({
          ...cached,
          source: "tmdb",
          poster: "/old.jpg",
        });
      }
      const gate = Promise.withResolvers<void>();
      const calls: (string | null)[] = [];
      answerTmdb((language) => {
        calls.push(language);
        return gate.promise;
      });
      try {
        const views = await Promise.all(
          [0, 1].map(() => withAccountDisplay([page[0]], settings)),
        );
        for (const [item] of views) {
          expect(item.poster).toContain("/old.jpg");
          if (metadataLanguage === "fr-FR") expect(item.name).toBe("Ancien");
        }
      } finally {
        gate.resolve();
      }
      await background.settle();
      resetTranslationMemory();
      resetPosterMemory();
      const [renewed] = await withAccountDisplay([page[0]], settings);
      expect(renewed.poster).toContain("/one.jpg");
      if (metadataLanguage === "fr-FR") expect(renewed.name).toBe("Nom un");
      expect(calls).toEqual([metadataLanguage === "fr-FR" ? "fr-FR" : null]);
    },
  );

  it("ignores expired misses, invalid paths and data older than the grace period", async () => {
    const calls: (string | null)[] = [];
    answerTmdb(async (language) => {
      calls.push(language);
    });
    await supabase.from("title_translations").insert([
      {
        language: "fr-FR",
        imdb_id: page[0].id,
        poster_path: "/too-old.jpg",
        title: "Old",
        description: null,
        checked_at: new Date(Date.now() - 61 * 86400000).toISOString(),
      },
      {
        language: "fr-FR",
        imdb_id: page[1].id,
        poster_path: "//bad.example",
        title: null,
        description: null,
        checked_at: new Date(Date.now() - 8 * 86400000).toISOString(),
      },
    ]);
    const [one, two] = await withAccountDisplay(page.slice(0, 2), {
      posterSource: "tmdb",
      metadataLanguage: "fr-FR",
      rpdbApiKey: null,
    });
    expect(one.poster).toContain("/one.jpg");
    expect(two.poster).not.toContain("bad.example");
    expect(two.description).toContain("Intrigue deux");
    expect(calls).toEqual(["fr-FR", "fr-FR"]);
  });

  it.each([
    [
      "fr-FR",
      ["Nom un", page[1].name, page[2].name, "Nom trois"],
      ["Intrigue un", "Intrigue deux", `Plot ${page[2].id}`, "Plot tt0000003"],
    ],
    [
      "stremio",
      page.map(({ name }) => name),
      [undefined, undefined, `Plot ${page[2].id}`, undefined],
    ],
  ] as const)(
    "serves a page with TMDB posters and %s metadata",
    async (metadataLanguage, names, plots) => {
      answerTmdb();

      const items = await withAccountDisplay(page, {
        posterSource: "tmdb",
        rpdbApiKey: null,
        metadataLanguage,
      });

      expect(items.map(({ name }) => name)).toEqual(names);
      expect(items.map(({ poster }) => poster)).toEqual([
        "https://image.tmdb.org/t/p/w342/one.jpg",
        "https://m.media-amazon.com/images/M/tt0000002._V1_QL85_UX450_.jpg",
        null,
        "https://image.tmdb.org/t/p/w342/three.jpg",
      ]);
      expect(items.map((item) => item.description)).toEqual(
        plots.map(
          (plot, index) =>
            plot &&
            `Detected by Stremlist on 1 Dec\n\n${plot}\n\nMore on IMDb: https://imdb.com/${page[index].id}`,
        ),
      );
      expect(items[2].background).toBeUndefined();
      expect(items[3].background).toBe(
        "https://images.metahub.space/background/medium/tt0000003/img",
      );
    },
  );

  it("translates a page that keeps its IMDb posters", async () => {
    answerTmdb();

    const [item] = await withAccountDisplay([page[0]], {
      posterSource: "imdb",
      rpdbApiKey: null,
      metadataLanguage: "fr-FR",
    });

    expect(item).toMatchObject({
      name: "Nom un",
      poster:
        "https://m.media-amazon.com/images/M/tt0000001._V1_QL85_UX450_.jpg",
    });
  });

  it("merges TMDB poster and localized text into one /find?language call for catalog and detail", async () => {
    const calls: { id: string; language: string | null }[] = [];
    server.use(
      http.get(
        "https://api.themoviedb.org/3/find/:id",
        ({ params, request }) => {
          const id = String(params.id);
          const language = new URL(request.url).searchParams.get("language");
          calls.push({ id, language });
          if (id === "tt0000001") {
            return HttpResponse.json({
              movie_results: [
                {
                  poster_path:
                    language === "fr-FR" ? "/fr-one.jpg" : "/en-one.jpg",
                  title: language === "fr-FR" ? "Nom un" : "Name one",
                  overview: language === "fr-FR" ? "Intrigue un" : "Plot one",
                },
              ],
              tv_results: [],
            });
          }
          return HttpResponse.json({ movie_results: [], tv_results: [] });
        },
      ),
    );

    const settings = {
      posterSource: "tmdb" as const,
      rpdbApiKey: null,
      metadataLanguage: "fr-FR" as const,
    };

    const [catalogItem] = await withAccountDisplay(
      [page[0]],
      settings,
      "catalog",
    );
    expect(calls).toEqual([{ id: "tt0000001", language: "fr-FR" }]);
    expect(catalogItem).toMatchObject({
      name: "Nom un",
      poster: "https://image.tmdb.org/t/p/w342/fr-one.jpg",
      description:
        "Detected by Stremlist on 1 Dec\n\nIntrigue un\n\nMore on IMDb: https://imdb.com/tt0000001",
      background:
        "https://images.metahub.space/background/medium/tt0000001/img",
      logo: "https://images.metahub.space/logo/medium/tt0000001/img",
    });
    expect(
      postgrestRequests.some(({ table }) => table === "title_posters"),
    ).toBe(false);

    const [detailItem] = await withAccountDisplay(
      [page[0]],
      settings,
      "detail",
    );
    expect(calls).toEqual([{ id: "tt0000001", language: "fr-FR" }]);
    expect(detailItem).toMatchObject({
      name: "Nom un",
      poster: "https://image.tmdb.org/t/p/w500/fr-one.jpg",
    });

    const [englishItem] = await withAccountDisplay([page[0]], {
      ...settings,
      metadataLanguage: "en-US",
    });
    expect(englishItem.poster).toBe(
      "https://image.tmdb.org/t/p/w342/en-one.jpg",
    );
    expect(englishItem.name).toBe("Name tt0000001");
  });

  it.each(["Ancien", null])(
    "uses a cached TMDB poster for an old translation (%s) without fetching it again",
    async (title) => {
      const calls: (string | null)[] = [];
      answerTmdb(async (language) => {
        calls.push(language);
      });
      const checked_at = new Date().toISOString();
      await supabase.from("title_translations").insert({
        language: "fr-FR",
        imdb_id: page[0].id,
        title,
        description: null,
        checked_at,
      });
      await supabase.from("title_posters").insert({
        source: "tmdb",
        imdb_id: page[0].id,
        poster: "/stored.jpg",
        checked_at,
      });
      const [item] = await withAccountDisplay([page[0]], {
        posterSource: "tmdb",
        metadataLanguage: "fr-FR",
        rpdbApiKey: null,
      });
      expect(item.name).toBe(title ?? page[0].name);
      expect(item.poster).toContain("/w342/stored.jpg");
      expect(calls).toEqual([]);
    },
  );

  it("looks up the neutral poster once for legacy translations without a cached poster", async () => {
    const calls: string[] = [];
    server.use(
      http.get("https://api.themoviedb.org/3/find/:id", ({ request }) => {
        calls.push(request.url);
        return HttpResponse.json({ movie_results: [], tv_results: [] });
      }),
    );

    await supabase.from("title_translations").insert({
      language: "fr-FR",
      imdb_id: "tt0000001",
      title: "Ancien titre",
      description: "Ancienne intrigue",
      checked_at: new Date().toISOString(),
    });

    const settings = {
      posterSource: "tmdb" as const,
      rpdbApiKey: null,
      metadataLanguage: "fr-FR" as const,
    };

    const [catalogItem] = await withAccountDisplay(
      [page[0]],
      settings,
      "catalog",
    );
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]).searchParams.has("language")).toBe(false);
    expect(catalogItem).toMatchObject({
      name: "Ancien titre",
      description:
        "Detected by Stremlist on 1 Dec\n\nAncienne intrigue\n\nMore on IMDb: https://imdb.com/tt0000001",
      poster:
        "https://m.media-amazon.com/images/M/tt0000001._V1_QL85_UX450_.jpg",
    });

    const [detailItem] = await withAccountDisplay(
      [page[0]],
      settings,
      "detail",
    );
    expect(detailItem.poster).toBe(page[0].poster);
  });

  it("keeps a legacy translation and fills its missing TMDB poster", async () => {
    const calls: (string | null)[] = [];
    answerTmdb(async (language) => {
      calls.push(language);
    });
    await supabase.from("title_translations").insert({
      language: "fr-FR",
      imdb_id: page[0].id,
      title: "Ancien",
      description: null,
      checked_at: new Date().toISOString(),
    });
    const settings = {
      posterSource: "tmdb",
      metadataLanguage: "fr-FR",
      rpdbApiKey: null,
    } as const;
    for (const view of ["catalog", "detail"] as const) {
      const [item] = await withAccountDisplay([page[0]], settings, view);
      expect(item.name).toBe("Ancien");
      expect(item.poster).toContain("one.jpg");
    }
    expect(calls).toEqual([null]);
  });

  it("falls back to IMDb poster on TMDB failure or response without poster_path", async () => {
    server.use(
      http.get("https://api.themoviedb.org/3/find/:id", ({ params }) => {
        if (params.id === "tt0000001") {
          return HttpResponse.json({
            movie_results: [
              { title: "Sans affiche", overview: "Résumé", poster_path: null },
            ],
            tv_results: [],
          });
        }
        return new HttpResponse("down", { status: 500 });
      }),
    );

    const [noPoster, failed] = await withAccountDisplay(
      [page[0], page[1]],
      {
        posterSource: "tmdb",
        rpdbApiKey: null,
        metadataLanguage: "fr-FR",
      },
      "catalog",
    );

    expect(noPoster).toMatchObject({
      name: "Sans affiche",
      poster:
        "https://m.media-amazon.com/images/M/tt0000001._V1_QL85_UX450_.jpg",
    });
    expect(failed).toMatchObject({
      name: "Name tt0000002",
      poster:
        "https://m.media-amazon.com/images/M/tt0000002._V1_QL85_UX450_.jpg",
    });
  });
});
