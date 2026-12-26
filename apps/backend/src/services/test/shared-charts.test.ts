import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  movie,
  useTestEncryptionKey,
} from "../../test/helpers/account.fixture";
import { useBackgroundTasks } from "../../test/helpers/background.test-utils";
import { cache } from "../../test/helpers/list-cache.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
import { FakeImdb, IMDB_GRAPHQL } from "../../test/helpers/imdb.test-utils";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  r2Objects,
  r2Puts,
  r2Unreadable,
  r2Unwritable,
  resetR2,
} from "../../test/helpers/r2.test-utils";
import {
  FakeSimkl,
  SIMKL_CDN,
  useSimklApp,
} from "../../test/helpers/simkl.test-utils";
import { FakeTrakt, useTraktApp } from "../../test/helpers/trakt.test-utils";
import app from "../../index";
import { clearTrendingReads } from "../../providers/simkl/trending";
import { forgetEnrichedTitles } from "../../titles/enrich";
import { getCachedList } from "../list-cache";
import { resetPreviewReadings } from "../list-preview";
import { getListCatalog } from "../lists";
import type { ListRead } from "../lists";
import { clearPublicSourceReads } from "../public-source-reads";

const FIRST_LIST = "22222222-2222-4222-8222-222222222222";
const OTHER_LIST = "33333333-3333-4333-8333-333333333333";
const CHART = "movies/week_100.json";
const SOURCE = { provider: "simkl", sourceRef: "trending/movies" } as const;
const SHARED_KEY = "charts/v1/simkl%3Atrending%2Fmovies.json";
const HOUR = 60 * 60_000;

const OLD = movie("tt0000001");
const NEW = movie("tt0000002");

const imdb = new FakeImdb();
const simkl = new FakeSimkl();
const trakt = new FakeTrakt();
const server = useMswServer();
const background = useBackgroundTasks();

function serve(metas: StremioMeta[]) {
  simkl.trending.set(CHART, metas);
  for (const meta of metas) imdb.titles.set(meta.id, meta);
}

async function onAnotherServer() {
  await background.settle();
  clearTrendingReads();
  clearPublicSourceReads();
  forgetEnrichedTitles();
  resetPreviewReadings();
}

async function open(
  listId: string,
  {
    policy = "catalog",
    catalogSettings,
  }: { policy?: ListRead["policy"]; catalogSettings?: CatalogSettings } = {},
) {
  const { metas } = await getListCatalog(
    { id: listId, ...SOURCE, catalogSettings },
    {
      accountId: "sl_0000000000000000000000",
      sort: { by: "added_at", order: "asc" },
      allowConnection: false,
      policy,
    },
  );
  return metas.map(({ id }) => id);
}

let clock = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  clock += HOUR;
  vi.setSystemTime(clock);
  vi.stubEnv("TMDB_READ_ACCESS_TOKEN", "");
  vi.stubEnv("TMDB_API_KEY", "");
  useSimklApp();
  useTraktApp();
  useTestEncryptionKey();
  db.reset();
  resetRpc();
  resetR2();
  cache.reset();
  clearTrendingReads();
  forgetEnrichedTitles();
  resetPreviewReadings();
  imdb.reset();
  simkl.reset();
  trakt.reset();
  server.use(imdb.handler, trakt.handler, ...simkl.handlers);
  serve([OLD]);
});

afterEach(() => {
  clock = Date.now();
  vi.unstubAllEnvs();
});

it("gives a chart that one Account built to another one, with its age", async () => {
  expect(await open(FIRST_LIST)).toEqual([OLD.id]);
  await onAnotherServer();
  const builtAt = Date.now();
  vi.setSystemTime(builtAt + 5 * HOUR);
  serve([NEW]);
  imdb.requests.length = 0;

  expect(await open(OTHER_LIST)).toEqual([OLD.id]);
  expect(simkl.requestsOf(CHART)).toHaveLength(1);
  expect(imdb.requests).toEqual([]);
  await background.settle();
  const cached = await getCachedList(OTHER_LIST, SOURCE);
  expect(cached?.cachedAt.getTime()).toBeLessThanOrEqual(builtAt);

  await onAnotherServer();
  vi.setSystemTime(builtAt + 6 * HOUR + 1000);
  expect(await open(OTHER_LIST)).toEqual([NEW.id]);
  expect(simkl.requestsOf(CHART)).toHaveLength(2);
});

it("dates the movies of a shared chart for a List that hides by streaming date, and keeps the dates", async () => {
  const recent = movie("tt0000003", {
    released: new Date(Date.now() - 24 * HOUR).toISOString(),
  });
  serve([recent]);
  await open(FIRST_LIST);
  await onAnotherServer();
  const reads = simkl.requestsOf(CHART).length;

  vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
  let lookups = 0;
  server.use(
    http.get("https://api.themoviedb.org/3/movie/:id/release_dates", () => {
      lookups += 1;
      return HttpResponse.json({ id: 1, results: [] });
    }),
  );
  await getListCatalog(
    {
      id: OTHER_LIST,
      ...SOURCE,
      catalogSettings: { hideUnreleased: "digital" },
    },
    {
      accountId: "sl_0000000000000000000000",
      sort: { by: "added_at", order: "asc" },
      allowConnection: false,
      policy: "catalog",
    },
  );
  await background.settle();

  expect(simkl.requestsOf(CHART)).toHaveLength(reads);
  expect(lookups).toBe(1);
  const cached = await getCachedList(OTHER_LIST, SOURCE);
  expect(cached?.data.metas[0]).toHaveProperty("digitalCheckedAt");
});

it("asks for the streaming dates that a shared chart lacks", async () => {
  const released = new Date(Date.now() - 24 * HOUR).toISOString();
  const [dated, undated] = ["tt0000004", "tt0000005"].map((id) =>
    movie(id, { released }),
  );
  serve([dated, undated]);
  vi.stubEnv("TMDB_API_KEY", "test-tmdb-key");
  const lookups: unknown[] = [];
  let failing = true;
  server.use(
    http.get(
      "https://api.themoviedb.org/3/movie/:id/release_dates",
      ({ params }) => {
        lookups.push(params.id);
        return failing && params.id === undated.id
          ? new HttpResponse(null, { status: 403 })
          : HttpResponse.json({ id: 1, results: [] });
      },
    ),
  );
  const catalogSettings = { hideUnreleased: "digital" } as const;
  await open(FIRST_LIST, { catalogSettings });
  await onAnotherServer();
  failing = false;
  lookups.length = 0;
  await open(OTHER_LIST, { catalogSettings });

  expect(simkl.requestsOf(CHART)).toHaveLength(1);
  expect(lookups).toEqual([undated.id]);
});

it("previews a chart from the shared copy, and never writes one", async () => {
  const preview = async () => {
    const res = await app.request("/lists/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...SOURCE, sortOption: "added_at-asc" }),
    });
    return res.text();
  };
  const direct = await preview();
  expect(direct).toContain(OLD.id);
  await onAnotherServer();
  expect(r2Objects.has(SHARED_KEY)).toBe(false);

  await open(FIRST_LIST);
  await onAnotherServer();
  const reads = simkl.requestsOf(CHART).length;
  expect(await preview()).toBe(direct);
  expect(simkl.requestsOf(CHART)).toHaveLength(reads);
});

it("a manual refresh asks the Provider and updates the shared copy", async () => {
  await open(FIRST_LIST);
  await onAnotherServer();
  serve([NEW]);
  expect(await open(FIRST_LIST, { policy: "manual" })).toEqual([NEW.id]);
  await onAnotherServer();
  expect(await open(OTHER_LIST)).toEqual([NEW.id]);
  expect(simkl.requestsOf(CHART)).toHaveLength(2);
});

it.each([
  ["damaged", () => r2Objects.set(SHARED_KEY, "{")],
  [
    "of another chart",
    () =>
      r2Objects.set(
        SHARED_KEY,
        (r2Objects.get(SHARED_KEY) ?? "").replace("trending/movies", "x"),
      ),
  ],
  ["unreadable", () => r2Unreadable.add(SHARED_KEY)],
])("reads the Provider when the shared copy is %s", async (_, damage) => {
  await open(FIRST_LIST);
  await onAnotherServer();
  damage();
  serve([NEW]);
  expect(await open(OTHER_LIST)).toEqual([NEW.id]);
});

it("serves the chart when the shared copy cannot be written", async () => {
  r2Unwritable.add("charts/");
  expect(await open(FIRST_LIST)).toEqual([OLD.id]);
  await onAnotherServer();
  expect(r2Objects.has(SHARED_KEY)).toBe(false);
  expect(await open(OTHER_LIST)).toEqual([OLD.id]);
});

it("does not share a chart whose details IMDb could not give", async () => {
  server.use(
    http.post(IMDB_GRAPHQL, () => new HttpResponse(null, { status: 503 })),
    http.get("https://v3-cinemeta.strem.io/meta/movie/:id", () =>
      HttpResponse.json({ meta: { id: OLD.id, name: OLD.name } }),
    ),
  );
  expect(await open(FIRST_LIST)).toEqual([OLD.id]);
  await background.settle();
  expect(r2Objects.has(SHARED_KEY)).toBe(false);

  server.use(imdb.handler);
  clearTrendingReads();
  expect(await open(OTHER_LIST)).toEqual([OLD.id]);
  await onAnotherServer();
  expect(r2Objects.has(SHARED_KEY)).toBe(false);

  vi.setSystemTime(Date.now() + 7 * HOUR);
  expect(await open(FIRST_LIST)).toEqual([OLD.id]);
  await onAnotherServer();
  expect(r2Objects.has(SHARED_KEY)).toBe(false);
});

it.each([
  ["before the older build is saved", 0],
  ["while the older build is saved", 1],
])("keeps a newer copy that another server wrote %s", async (_, when) => {
  await open(FIRST_LIST);
  await onAnotherServer();
  const newer = (r2Objects.get(SHARED_KEY) ?? "")
    .replaceAll(OLD.id, NEW.id)
    .replace(/"fetchedAt":\d+/, `"fetchedAt":${Date.now() + 8 * HOUR}`);
  r2Objects.delete(SHARED_KEY);
  if (when === 0) {
    server.use(
      http.get(`${SIMKL_CDN}/*`, () => {
        r2Objects.set(SHARED_KEY, newer);
      }),
    );
  } else {
    r2Puts.before = (key) => {
      if (key === SHARED_KEY) r2Objects.set(SHARED_KEY, newer);
    };
  }
  expect(await open(OTHER_LIST)).toEqual([OLD.id]);
  await background.settle();
  expect(r2Objects.get(SHARED_KEY)).toBe(newer);
});

it("never shares the public list of a user", async () => {
  trakt.serve("/users/leo/watchlist", [OLD]);
  await getListCatalog(
    { id: FIRST_LIST, provider: "trakt", sourceRef: "users/leo/watchlist" },
    {
      accountId: "sl_0000000000000000000000",
      sort: { by: "added_at", order: "asc" },
      allowConnection: false,
      policy: "catalog",
    },
  );
  await background.settle();
  expect(
    [...r2Objects.keys()].filter((key) => key.startsWith("charts/")),
  ).toEqual([]);
});
