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
import { FakeImdb, IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import {
  unexpectedRequest,
  useMswServer,
} from "../../test/helpers/msw.test-utils";
import { createEnrichmentSession, enrichTitles } from "../enrich";

let nextId = 1000000;
function freshId() {
  nextId += 1;
  return `tt${nextId}`;
}

function meta(id: string, overrides: Partial<StremioMeta> = {}) {
  const value: StremioMeta = {
    id,
    type: "movie",
    name: `IMDb ${id}`,
    poster: null,
    posterShape: "poster",
    genres: [],
    description: "",
    ...overrides,
  };
  return value;
}

function fresh(m: StremioMeta) {
  const value: StremioMeta & { enrichedAt: string } = {
    ...m,
    enrichedAt: new Date().toISOString(),
  };
  return value;
}

const imdb = new FakeImdb();
const server = useMswServer();
let cinemetaRequests: Request[];

function cinemetaUrl(type: string, id: string) {
  return `https://v3-cinemeta.strem.io/meta/${type}/${id}.json`;
}

function serveCinemeta(respond: (url: string, request: Request) => Response) {
  server.use(
    http.get("https://v3-cinemeta.strem.io/meta/:type/:id", ({ request }) => {
      cinemetaRequests.push(request);
      return respond(request.url, request);
    }),
  );
}

function requestedUrls() {
  return cinemetaRequests.map((request) => request.url);
}

function imdbDown() {
  server.use(
    http.post(IMDB_GRAPHQL, () => new HttpResponse(null, { status: 503 })),
  );
}

function titleBatches() {
  return imdb.requestsOf("TitlesById").map(({ variables }) => variables.ids);
}

beforeEach(() => {
  imdb.reset();
  cinemetaRequests = [];
  server.use(imdb.handler);
  serveCinemeta(() => new HttpResponse("not found", { status: 404 }));
  vi.spyOn(console, "error");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("enrichTitles", () => {
  it("does not renew the enrichment timestamp on memory reuse", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const id = freshId();
    const at = new Date("2026-02-01T00:00:00Z");
    vi.setSystemTime(at);
    imdb.titles.set(id, meta(id));
    await enrichTitles([{ imdbId: id }]);
    vi.setSystemTime(at.getTime() + 60 * 60_000);
    expect((await enrichTitles([{ imdbId: id }])).get(id)?.enrichedAt).toBe(
      at.toISOString(),
    );
  });

  it("re-enriches expired and undated metadata while retaining recent entries", async () => {
    const [old, legacy, recent] = [freshId(), freshId(), freshId()];
    const previous = new Map<string, StremioMeta & { enrichedAt?: string }>([
      [
        old,
        {
          ...meta(old),
          enrichedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(),
        },
      ],
      [legacy, meta(legacy)],
      [recent, fresh(meta(recent))],
    ]);
    for (const id of [old, legacy, recent]) {
      imdb.titles.set(id, meta(id, { imdbRating: "8.7" }));
    }
    const result = await enrichTitles(
      [old, legacy, recent].map((imdbId) => ({ imdbId })),
      previous,
    );
    expect(titleBatches()).toEqual([[old, legacy]]);
    expect(result.get(old)?.imdbRating).toBe("8.7");
    expect(result.get(legacy)?.enrichedAt).toBeDefined();
    expect(result.get(recent)).toEqual(previous.get(recent));
  });

  it("reuses metadata from the previous cache generation without any lookup", async () => {
    const id = freshId();
    const previous = new Map([[id, fresh(meta(id, { name: "Cached" }))]]);

    const result = await enrichTitles([{ imdbId: id }], previous);

    expect(result.get(id)?.name).toBe("Cached");
    expect(imdb.requests).toEqual([]);
    expect(requestedUrls()).toEqual([]);
  });

  it("asks IMDb in one batch for every unknown Title", async () => {
    const [a, b, known] = [freshId(), freshId(), freshId()];
    for (const id of [a, b, known]) imdb.titles.set(id, meta(id));

    const result = await enrichTitles(
      [{ imdbId: a }, { imdbId: known }, { imdbId: b }, { imdbId: a }],
      new Map([[known, fresh(meta(known, { name: "Known" }))]]),
    );

    expect(titleBatches()).toEqual([[a, b]]);
    expect([...result.keys()].sort()).toEqual([a, b, known].sort());
    expect(requestedUrls()).toEqual([]);
  });

  it("lets a short list finish while three large imports share five IMDb slots", async () => {
    const short = freshId();
    const lists = Array.from({ length: 3 }, () =>
      Array.from({ length: 501 }, freshId),
    );
    for (const id of [short, ...lists.flat()]) imdb.titles.set(id, meta(id));
    const release = Promise.withResolvers<void>();
    let blocked = 0;
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        if (!(await request.clone().text()).includes(short)) {
          blocked++;
          await release.promise;
        }
        return imdb.answer(request);
      }),
    );

    const imports = lists.map((ids) =>
      enrichTitles(ids.map((imdbId) => ({ imdbId }))),
    );
    try {
      await vi.waitFor(() => expect(blocked).toBe(5));
      const small = enrichTitles([{ imdbId: short }]);
      await vi.waitFor(() => expect(titleBatches()).toEqual([[short]]));
      expect((await small).has(short)).toBe(true);
      expect(blocked).toBe(5);
    } finally {
      release.resolve();
    }
    const results = await Promise.all(imports);
    expect(results.map((result) => [...result.keys()])).toEqual(lists);
    expect(titleBatches()).toHaveLength(10);
    expect(requestedUrls()).toEqual([]);
  });

  it("remembers IMDb answers for the next refresh", async () => {
    const id = freshId();
    imdb.titles.set(id, meta(id));

    await enrichTitles([{ imdbId: id }]);
    const again = await enrichTitles([{ imdbId: id }]);

    expect(again.get(id)?.name).toBe(`IMDb ${id}`);
    expect(titleBatches()).toHaveLength(1);
  });

  it("falls back to Cinemeta when IMDb throws", async () => {
    const id = freshId();
    imdbDown();
    serveCinemeta((url, request) =>
      url === cinemetaUrl("series", id)
        ? HttpResponse.json({
            meta: {
              name: "From Cinemeta",
              poster: "https://img.example/p.jpg",
              genres: ["Drama"],
              description: "A show.",
              imdbRating: "8.1",
              releaseInfo: "2019-2023",
              runtime: "45 min",
              released: "2019-01-01T00:00:00.000Z",
              director: ["Someone"],
              cast: ["A", "B", "C", "D", "E", "F"],
            },
          })
        : unexpectedRequest(request),
    );

    const result = await enrichTitles([{ imdbId: id, type: "series" }]);

    expect(requestedUrls()).toEqual([cinemetaUrl("series", id)]);
    expect(result.get(id)).toMatchObject({
      id,
      type: "series",
      name: "From Cinemeta",
      poster: "https://img.example/p.jpg",
      posterShape: "poster",
      genres: ["Drama"],
      description: "A show.",
      imdbRating: "8.1",
      releaseInfo: "2019",
      runtime: "45m",
      released: "2019-01-01T00:00:00.000Z",
      director: ["Someone"],
      cast: ["A", "B", "C", "D", "E"],
    });
    expect(cinemetaRequests[0].headers.get("User-Agent")).toMatch(
      /^Stremlist\//,
    );
  });

  it("asks only Cinemeta when IMDb is turned off", async () => {
    const id = freshId();
    process.env.DISABLED_PROVIDERS = "imdb";
    try {
      await enrichTitles([{ imdbId: id, type: "movie" }]);
    } finally {
      delete process.env.DISABLED_PROVIDERS;
    }

    expect(imdb.requests).toEqual([]);
    expect(requestedUrls()).toEqual([cinemetaUrl("movie", id)]);
  });

  it("asks Cinemeta only for Titles that IMDb did not answer", async () => {
    const [fromImdb, missing] = [freshId(), freshId()];
    imdb.titles.set(fromImdb, meta(fromImdb));
    serveCinemeta(() => HttpResponse.json({ meta: { name: "From Cinemeta" } }));

    const result = await enrichTitles([
      { imdbId: fromImdb, type: "movie" },
      { imdbId: missing, type: "movie" },
    ]);

    expect(requestedUrls()).toEqual([cinemetaUrl("movie", missing)]);
    expect(result.get(missing)?.name).toBe("From Cinemeta");
  });

  it("tries movie then series when the type is unknown", async () => {
    const id = freshId();
    imdbDown();
    serveCinemeta((url) =>
      url === cinemetaUrl("series", id)
        ? HttpResponse.json({ meta: { name: "A series" } })
        : HttpResponse.json({ meta: null }),
    );

    const result = await enrichTitles([{ imdbId: id }]);

    expect(requestedUrls()).toEqual([
      cinemetaUrl("movie", id),
      cinemetaUrl("series", id),
    ]);
    expect(result.get(id)).toMatchObject({ type: "series", name: "A series" });
  });

  it("leaves a Title out when nobody knows it, without throwing", async () => {
    const id = freshId();
    imdbDown();
    serveCinemeta(() => HttpResponse.error());

    const result = await enrichTitles([{ imdbId: id, type: "movie" }]);

    expect(result.has(id)).toBe(false);
  });

  it("keeps a 6,000-title list warm in memory without self-evicting its first titles", async () => {
    const ids = Array.from({ length: 6_000 }, freshId);
    for (const id of ids) imdb.titles.set(id, meta(id));

    const first = await enrichTitles(ids.map((imdbId) => ({ imdbId })));
    expect(first.size).toBe(6_000);
    const coldBatches = titleBatches().length;
    expect(coldBatches).toBe(24);

    const second = await enrichTitles(ids.map((imdbId) => ({ imdbId })));
    expect(second.size).toBe(6_000);
    expect([...second.keys()]).toEqual(ids);
    expect(titleBatches()).toHaveLength(coldBatches);
  });

  it("coalesces overlapping concurrent IMDb lookups while preserving each list's order", async () => {
    const [a, b, c, d] = [freshId(), freshId(), freshId(), freshId()];
    for (const id of [a, b, c, d]) imdb.titles.set(id, meta(id));
    const release = Promise.withResolvers<void>();
    let startedFirst = false;
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        if (!startedFirst) {
          startedFirst = true;
          await release.promise;
        }
        return imdb.answer(request);
      }),
    );

    const first = enrichTitles([a, b, c].map((imdbId) => ({ imdbId })));
    await vi.waitFor(() => expect(startedFirst).toBe(true));
    const second = enrichTitles([c, d, b].map((imdbId) => ({ imdbId })));
    release.resolve();

    const [resA, resB] = await Promise.all([first, second]);
    expect([...resA.keys()]).toEqual([a, b, c]);
    expect([...resB.keys()]).toEqual([c, d, b]);
    expect(titleBatches()).toEqual([[a, b, c], [d]]);
  });

  it("shares a failed IMDb request without treating it as a valid missing title", async () => {
    const titles = [{ imdbId: freshId(), type: "movie" as const }];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    server.use(
      http.post(IMDB_GRAPHQL, async () => {
        calls++;
        started.resolve();
        await release.promise;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    const owner = createEnrichmentSession();
    const joined = createEnrichmentSession();
    const first = owner.finish(titles);
    await started.promise;
    const second = joined.finish(titles);
    release.resolve();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(owner.failed).toBe(true);
    expect(joined.failed).toBe(true);
  });

  it("streams full 250-title batches early and skips IMDb for titles fresh in previous", async () => {
    const ids = Array.from({ length: 510 }, freshId);
    for (const id of ids) imdb.titles.set(id, meta(id));
    const prevGate =
      Promise.withResolvers<
        Map<string, StremioMeta & { enrichedAt?: string }>
      >();

    const session = createEnrichmentSession(prevGate.promise, {
      expectedCount: ids.length,
    });
    session.enqueue(ids.slice(0, 300).map((imdbId) => ({ imdbId })));
    await Promise.resolve();
    expect(titleBatches()).toEqual([]);

    prevGate.resolve(
      new Map([[ids[0], fresh(meta(ids[0], { name: "Prev" }))]]),
    );
    await vi.waitFor(() => expect(titleBatches()).toHaveLength(1));
    expect(titleBatches()[0]).toEqual(ids.slice(1, 251));

    session.enqueue(ids.slice(300).map((imdbId) => ({ imdbId })));
    const result = await session.finish(ids.map((imdbId) => ({ imdbId })));

    expect([...result.keys()]).toEqual(ids);
    expect(result.get(ids[0])?.name).toBe("Prev");
    expect(titleBatches()).toEqual([
      ids.slice(1, 251),
      ids.slice(251, 501),
      ids.slice(501),
    ]);
  });

  it("lets a shorter bulk import finish ahead of a longer queued import in the 5-slot pool", async () => {
    const longIds = Array.from({ length: 2_500 }, freshId);
    const mediumIds = Array.from({ length: 300 }, freshId);
    for (const id of [...longIds, ...mediumIds]) imdb.titles.set(id, meta(id));

    const firstWave: PromiseWithResolvers<void>[] = [];
    const waveFull = Promise.withResolvers<void>();
    const seenOrder: string[] = [];
    server.use(
      http.post(IMDB_GRAPHQL, async ({ request }) => {
        const body = await request.clone().text();
        const label =
          body.includes(mediumIds[0]) || body.includes(mediumIds[250])
            ? "medium"
            : "long";
        seenOrder.push(label);
        if (firstWave.length < 5) {
          const gate = Promise.withResolvers<void>();
          firstWave.push(gate);
          if (firstWave.length === 5) waveFull.resolve();
          await gate.promise;
        }
        return imdb.answer(request);
      }),
    );

    const longWork = enrichTitles(longIds.map((imdbId) => ({ imdbId })));
    await waveFull.promise;

    const mediumWork = enrichTitles(mediumIds.map((imdbId) => ({ imdbId })));
    for (const gate of firstWave) gate.resolve();

    const [longRes, mediumRes] = await Promise.all([longWork, mediumWork]);
    expect(longRes.size).toBe(2_500);
    expect(mediumRes.size).toBe(300);
    expect(seenOrder.slice(0, 5)).toEqual([
      "long",
      "long",
      "long",
      "long",
      "long",
    ]);
    expect(seenOrder.slice(5, 7)).toEqual(["medium", "medium"]);
  });
});
