import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import app from "../index.js";
import { movie } from "./helpers/account.fixture.js";
import { useBackgroundTasks } from "./helpers/background.test-utils.js";
import {
  cinemetaWithoutTitles,
  FakeImdb,
  IMDB_GRAPHQL,
  imdbRequest,
} from "./helpers/imdb.test-utils.js";
import {
  FakeLetterboxd,
  letterboxdPage,
} from "./helpers/letterboxd.test-utils.js";
import { FakeWikidata } from "./helpers/wikidata.test-utils.js";
import { cache } from "./helpers/list-cache.test-utils.js";
import { db, resetRpc } from "./helpers/mock-supabase.js";
import { useMswServer } from "./helpers/msw.test-utils.js";
import { resetR2 } from "./helpers/r2.test-utils.js";
import { FakeTrakt, useTraktApp } from "./helpers/trakt.test-utils.js";
import { resetPreviewReadings, warmPreview } from "../services/list-preview.js";
import { forgetResolvedIds } from "../titles/resolver.js";
import { forgetEnrichedTitles } from "../titles/enrich.js";

const server = useMswServer();
useBackgroundTasks();
const imdb = new FakeImdb();
const trakt = new FakeTrakt();
const letterboxd = new FakeLetterboxd();
const wikidata = new FakeWikidata();

const TITLES = Array.from({ length: 40 }, (_, index) =>
  movie(`tt${1_000_000 + index}`, { name: `Film ${index}` }),
);
const ids = (from: number, to: number) =>
  TITLES.slice(from, to).map(({ id }) => id);

const lineSchema = z.looseObject({
  ok: z.boolean().optional(),
  partial: z.literal(true).optional(),
  titleCount: z.number().optional(),
  catalogs: z
    .array(z.object({ titles: z.array(z.object({ id: z.string() })) }))
    .default([]),
});
type Line = z.infer<typeof lineSchema>;
const parseLine = (line: string) => lineSchema.parse(JSON.parse(line));

function preview(body: Record<string, unknown> = {}) {
  return app.request("/lists/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "trakt",
      sourceRef: "users/a/watchlist",
      sortOption: "added_at-asc",
      displayMode: "movie",
      firstTitles: true,
      ...body,
    }),
  });
}

async function firstLine(response: Response) {
  const reader = response.body?.getReader();
  const chunk = await reader?.read();
  return {
    first: parseLine(new TextDecoder().decode(chunk?.value)),
    last: async () => {
      let text = "";
      for (;;) {
        const part = await reader?.read();
        if (!part || part.done) return parseLine(text);
        text += new TextDecoder().decode(part.value);
      }
    },
  };
}

async function lines(response: Response) {
  return (await response.text()).trim().split("\n").map(parseLine);
}

const shown = (line: Line) => line.catalogs[0].titles.map(({ id }) => id);

beforeEach(() => {
  useTraktApp();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  resetPreviewReadings();
  forgetEnrichedTitles();
  forgetResolvedIds();
  imdb.reset();
  trakt.reset();
  letterboxd.reset();
  wikidata.reset();
  server.use(
    imdb.handler,
    trakt.handler,
    ...letterboxd.handlers,
    wikidata.handler,
    cinemetaWithoutTitles,
  );
  for (const title of TITLES) imdb.titles.set(title.id, title);
  trakt.serve("/users/a/watchlist", TITLES);
});

describe("first titles of a preview", () => {
  it("sends them while the details of the whole list are still missing", async () => {
    const rest = Promise.withResolvers<void>();
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { variables } = imdbRequest.parse(await request.clone().json());
        if (Array.isArray(variables.ids) && variables.ids.length > 20)
          await rest.promise;
        return imdb.answer(request);
      }),
    );
    const { first, last: whole } = await firstLine(await preview());
    expect(first.partial).toBe(true);
    expect(shown(first)).toEqual(ids(0, 12));

    rest.resolve();
    const last = await whole();
    expect(last).toMatchObject({ ok: true, titleCount: 40 });
    expect(shown(last)).toEqual(ids(0, 12));
  });

  it.each([
    ["list", "users/alice/lists/big", "alice/list/big", "added_at-asc"],
    ["watchlist", "users/alice/watchlist", "alice/watchlist", "added_at-desc"],
  ])(
    "sends them after the first page of a Letterboxd %s",
    async (_kind, sourceRef, path, sortOption) => {
      const url = `https://letterboxd.com/${path}/`;
      const numbers = TITLES.map((_, index) => index + 1);
      for (const number of numbers)
        wikidata.link("P6127", `film-${number}`, TITLES[number - 1].id);
      const rest = Promise.withResolvers<void>();
      letterboxd.serve(
        url,
        letterboxdPage(numbers.slice(0, 20), `/${path}/page/2/`),
      );
      letterboxd.serve(`${url}page/2/`, async () => {
        await rest.promise;
        return new HttpResponse(letterboxdPage(numbers.slice(20)));
      });
      const { first, last } = await firstLine(
        await preview({ provider: "letterboxd", sourceRef, sortOption }),
      );
      expect(first.partial).toBe(true);
      expect(shown(first)).toEqual(ids(0, 12));
      rest.resolve();
      const whole = await last();
      expect(whole).toMatchObject({ ok: true, titleCount: 40 });
      expect(shown(whole)).toEqual(shown(first));
    },
  );

  it("sends no extra ID lookup for a list of one page", async () => {
    const url = "https://letterboxd.com/alice/list/small/";
    TITLES.forEach(({ id }, index) =>
      wikidata.link("P6127", `film-${index + 1}`, id),
    );
    letterboxd.serve(url, letterboxdPage(TITLES.map((_, index) => index + 1)));
    const request = {
      provider: "letterboxd",
      sourceRef: "users/alice/lists/small",
    };
    const answer = await lines(await preview(request));
    expect(shown(answer[0])).toEqual(ids(0, 12));
    expect(answer.at(-1)).toMatchObject({ ok: true, titleCount: 40 });
    const lookups = wikidata.queries.length;
    expect(letterboxd.urls).toEqual([url]);

    resetPreviewReadings();
    forgetResolvedIds();
    db.reset();
    await lines(await preview({ ...request, firstTitles: undefined }));
    expect(wikidata.queries).toHaveLength(lookups * 2);
  });

  it.each([
    ["added_at-asc", ids(0, 12)],
    ["added_at-desc", ids(28, 40).toReversed()],
  ])(
    "asks IMDb for a few titles beside the whole list (%s)",
    async (sortOption, expected) => {
      imdb.lists.set("ls123456789", TITLES);
      const rest = Promise.withResolvers<void>();
      const sizes: unknown[] = [];
      server.use(
        http.post(IMDB_GRAPHQL, async ({ request }) => {
          const { variables } = imdbRequest.parse(await request.clone().json());
          sizes.push(variables.first);
          if (variables.first !== 24) await rest.promise;
          return imdb.answer(request);
        }),
      );
      const { first, last } = await firstLine(
        await preview({
          provider: "imdb",
          sourceRef: "ls123456789",
          sortOption,
        }),
      );
      expect(first.partial).toBe(true);
      expect(shown(first)).toEqual(expected);
      rest.resolve();
      const whole = await last();
      expect(whole).toMatchObject({ ok: true, titleCount: 40 });
      expect(shown(whole)).toEqual(expected);
      expect(sizes).toHaveLength(2);
    },
  );

  it("sends them when the check of the link already reads the IMDb list", async () => {
    imdb.lists.set("ls123456789", TITLES);
    const rest = Promise.withResolvers<void>();
    let wholeReads = 0;
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { variables } = imdbRequest.parse(await request.clone().json());
        if (Number(variables.first) > 24) {
          wholeReads += 1;
          await rest.promise;
        }
        return imdb.answer(request);
      }),
    );
    const source = { provider: "imdb", sourceRef: "ls123456789" } as const;
    const warm = warmPreview(source);
    const { first, last } = await firstLine(await preview(source));
    expect(first.partial).toBe(true);
    expect(shown(first)).toEqual(ids(0, 12));
    rest.resolve();
    expect(await last()).toMatchObject({ ok: true, titleCount: 40 });
    await warm;
    expect(wholeReads).toBe(1);
  });

  it("still sends the whole IMDb list when the request for a few titles fails", async () => {
    imdb.lists.set("ls123456789", TITLES);
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const { variables } = imdbRequest.parse(await request.clone().json());
        return variables.first === 24
          ? new HttpResponse(null, { status: 503 })
          : imdb.answer(request);
      }),
    );
    const answer = await lines(
      await preview({ provider: "imdb", sourceRef: "ls123456789" }),
    );
    expect(answer.at(-1)).toMatchObject({ ok: true, titleCount: 40 });
  });

  it("starts from the newest titles when the list shows them first", async () => {
    const answer = await lines(await preview({ sortOption: "added_at-desc" }));
    expect(answer).toHaveLength(2);
    expect(shown(answer[0])).toEqual(ids(28, 40).toReversed());
    expect(shown(answer[1])).toEqual(shown(answer[0]));
  });

  it.each([
    ["another sort", { sortOption: "title-asc" }],
    ["a filter", { catalogSettings: { minRating: 7 } }],
    ["hidden watched titles", { catalogSettings: { hideWatched: ["trakt"] } }],
    [
      "a merged list",
      {
        mergedSources: [
          { provider: "trakt", sourceRef: "users/someone/watchlist" },
        ],
      },
    ],
    ["no request for them", { firstTitles: undefined }],
  ])("answers once with %s", async (_label, body) => {
    trakt.serve("/users/someone/watchlist", TITLES.slice(0, 1));
    const response = await preview(body);
    expect(response.headers.get("content-type")).toContain("application/json");
    const answer = await lines(response);
    expect(answer).toHaveLength(1);
    expect(answer[0].ok).toBe(true);
  });

  it("still sends the whole preview when the first titles fail", async () => {
    let calls = 0;
    server.use(
      http.post(IMDB_GRAPHQL, ({ request }) => {
        calls += 1;
        return calls === 1
          ? new HttpResponse(null, { status: 503 })
          : imdb.answer(request);
      }),
    );
    const answer = await lines(await preview());
    expect(answer.at(-1)).toMatchObject({ ok: true, titleCount: 40 });
  });

  it("ends with the problem of a list that cannot be read", async () => {
    server.use(
      http.get("https://api.trakt.tv/users/a/watchlist", () =>
        HttpResponse.json(null, { status: 404 }),
      ),
    );
    expect(await lines(await preview())).toEqual([
      { ok: false, reason: "not_found", catalogs: [] },
    ]);
  });
});
