import { createServer } from "node:http";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import type {
  CatalogPreviewRow,
  PreviewTitle,
} from "@stremlist/shared/catalog-preview";
import {
  type PreviewRequest,
  accountId,
  ago,
  backend,
  baseRoutes,
  captureConfig,
  configuration,
  connected,
  holdToasts,
  fitConfigurePage,
  imdbUser,
  legacyConfiguration,
  MINUTE,
  openFilters,
  parseBody,
  isPreviewRequest,
  previewOf,
  resolved,
  routeResolve,
  row,
  SAVED_REINSTALL,
  toJson,
  routeConnectionSources,
  routePreview,
} from "./config.fixture";

const PASTE = "Paste a link to a watchlist or list";
const NEEDS_REINSTALL = "These changes need a reinstall.";
const LIST_LINK = "https://www.imdb.com/list/ls99887766/";
const IMDB_REQUEST = {
  firstTitles: true,
  posterLookup: null,
  provider: "imdb",
  sortOption: "added_at-asc",
  displayMode: "split",
  catalogSettings: {},
};

test("a pasted List opens its preview at once, a saved List only on request", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  await routeResolve(browser, () => resolved("imdb", "ls99887766", "list"));
  const requests = await routePreview(browser, (request) => previewOf(request));
  await app.open(`/configure?account=${accountId}`);
  await expect(screen.getByText("Test catalog")).toBeVisible();
  await expect(
    screen.getByRole("button", "Preview Test catalog"),
  ).toHaveAttribute("aria-expanded", "false");
  expect(requests).toHaveLength(0);

  await screen.getByLabel(PASTE).fill(LIST_LINK);
  await screen.getByRole("button", "Add", { exact: true }).tap();
  await expect(screen.getByText("IMDb · List · ls99887766")).toBeVisible();
  await expect(screen.getByText("The Shawshank Redemption")).toBeVisible();
  await expect(screen.getByText("The Godfather")).toBeVisible();
  await expect(
    screen.getByRole("link", "The Godfather (1972), on IMDb"),
  ).toHaveAttribute("href", "https://www.imdb.com/title/tt0068646/");
  await expect(
    screen.getByText(
      "This list has no TV shows, so this catalog stays empty in Stremio.",
      { exact: false },
    ),
  ).toBeVisible();
  await expect(
    screen.getByRole("heading", /^Titles not found/),
  ).not.toBeVisible();
  expect(requests).toEqual([
    { ...IMDB_REQUEST, accountKey: accountId, sourceRef: "ls99887766" },
  ]);

  const toggle = screen.getByRole("button", "Preview Test catalog");
  const preview = browser.waitForResponse(`${backend}/lists/preview`);
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await preview;
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ provider: "imdb", sourceRef: imdbUser });
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("the preview follows the sort and Show of the List", async ({
  app,
  browser,
  screen,
}) => {
  const submissions = await captureConfig(browser);
  const requests = await routePreview(browser, (request) =>
    previewOf(request, { typeCounts: { movie: 2, series: 3 }, titleCount: 5 }),
  );
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(screen.getByText("5 titles")).toBeVisible();
  await expect(screen.getByText(NEEDS_REINSTALL)).not.toBeVisible();

  await screen.getByRole("combobox", "Sort order").tap();
  await screen.getByRole("option", "IMDb Rating (Highest First)").tap();
  await expect.poll(() => requests.at(-1)?.sortOption).toBe("rating-desc");
  await expect(screen.getByText(NEEDS_REINSTALL)).not.toBeVisible();

  await screen.getByRole("button", "Settings for Test catalog").tap();
  await screen.getByRole("radio", "Movies only").tap();
  await expect.poll(() => requests.at(-1)?.displayMode).toBe("movie");
  await expect(
    screen.getByText(
      "3 TV shows of this list do not show, because Show is set to Movies only.",
    ),
  ).toBeVisible();
  await expect(screen.getByRole("heading", /^TV shows/)).not.toBeVisible();
  await expect(screen.getByText(NEEDS_REINSTALL)).toBeVisible();
  expect(submissions).toHaveLength(0);
});

test("a setting updates the preview at once, and quick changes ask only for the last", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  const requests = await routePreview(browser, (request) => previewOf(request));
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Settings for Test catalog").tap();
  await expect(screen.getByRole("radio", "Movies only")).toBeVisible();

  await browser.evaluate(async () => {
    const pause = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    const choose = (label: string) =>
      document
        .querySelector<HTMLElement>(`input[type=radio][aria-label="${label}"]`)
        ?.click();
    document
      .querySelector<HTMLElement>('[aria-label="Preview Test catalog"]')
      ?.click();
    while (!document.body.innerText.includes("The Godfather")) await pause(5);
    choose("Movies only");
    await pause(50);
    choose("TV shows only");
    await pause(50);
    choose("Together");
    return null;
  });
  await expect.poll(() => requests.at(-1)?.displayMode).toBe("mixed");
  expect(requests.map((request) => request.displayMode)).toEqual([
    "split",
    "movie",
    "mixed",
  ]);
});

test("Unresolved entries are listed, with the ones not checked yet", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  const entries = Array.from({ length: 7 }, (_, index) => ({
    title: `Unmatched entry ${index + 1}`,
    year: 2000 + index,
    type: "movie" as const,
    url:
      index === 0 ? "https://www.justwatch.com/fr/film/unmatched-entry" : null,
  }));
  await routePreview(browser, (request) =>
    previewOf(request, { unresolved: { count: 9, notCheckedYet: 2, entries } }),
  );
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(screen.getByRole("heading", /^Titles not found/)).toBeVisible();
  await expect(
    screen.getByText(
      "Stremlist could not match these titles with IMDb yet, so Stremio does not show them. Stremlist tries again at each refresh. 2 titles are not checked yet.",
    ),
  ).toBeVisible();
  await expect(screen.getByText("Unmatched entry 5")).toBeVisible();
  await expect(screen.getByText("Unmatched entry 6")).not.toBeVisible();
  await expect(
    screen.getByRole("link", "Open Unmatched entry 1"),
  ).toHaveAttribute(
    "href",
    "https://www.justwatch.com/fr/film/unmatched-entry",
  );

  await screen.getByRole("button", "Show all 7").tap();
  await expect(screen.getByText("Unmatched entry 7")).toBeVisible();
  await expect(screen.getByText("and 2 more")).toBeVisible();
  await screen.getByRole("button", "Show fewer").tap();
  await expect(screen.getByText("Unmatched entry 6")).not.toBeVisible();
});

test("a private Source list explains the problem without a retry", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  await routePreview(browser, () => ({ ok: false, reason: "private" }));
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(
    screen.getByText(
      "This IMDb watchlist is private. Make your watchlist public in your IMDb account settings.",
    ),
  ).toBeVisible();
  await expect(screen.getByRole("button", "Try again")).not.toBeVisible();
});

test("a failed preview offers Try again and then shows the titles", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  const requests = await routePreview(browser, (request, index) =>
    index === 0 ? null : previewOf(request),
  );
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(
    screen.getByText(
      "Could not load the preview. Check your connection and try again.",
    ),
  ).toBeVisible();
  await screen.getByRole("combobox", "Language").tap();
  await screen.getByLabel("Search language").fill("it-IT");
  await screen.getByRole("option", /Italiano/).tap();
  await expect(screen.getByRole("combobox", "Language")).toHaveText(/Italiano/);
  expect(requests).toHaveLength(1);
  await screen.getByRole("button", "Try again").tap();
  await expect(screen.getByText("The Shawshank Redemption")).toBeVisible();
  await expect(
    screen.getByText(
      "Could not load the preview. Check your connection and try again.",
    ),
  ).not.toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ metadataLanguage: "it-IT" });
});

test("a new setup previews its first List without an Account key", async ({
  app,
  browser,
  screen,
}) => {
  await baseRoutes(browser);
  await routeResolve(browser, () => resolved("imdb", "ls99887766", "list"));
  const requests = await routePreview(browser, (request) => previewOf(request));
  await app.open("/configure");
  await screen.getByLabel(PASTE).fill(LIST_LINK);
  await screen.getByRole("button", "Add", { exact: true }).tap();
  await expect(screen.getByText("The Godfather")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toHaveProperty("accountKey");
});

test("disconnecting the Provider reads the open preview again", async ({
  app,
  browser,
  screen,
}) => {
  const history = {
    ...configuration.lists[0],
    id: "00000000-0000-4000-8000-000000000002",
    provider: "trakt" as const,
    sourceRef: "me/history",
    catalogTitle: "Trakt history",
  };
  const withTrakt = {
    ...configuration,
    lists: [history],
    connections: [connected("trakt", "fixture-user")],
  };
  await baseRoutes(browser);
  let disconnected = false;
  await browser.route(`${backend}/${accountId}/config`, (route) =>
    route.fulfill({
      json: toJson(
        disconnected ? { ...withTrakt, connections: [] } : withTrakt,
      ),
    }),
  );
  await browser.route(
    `${backend}/${accountId}/connections/trakt`,
    async (route) => {
      disconnected = true;
      await route.fulfill({ json: { ok: true } });
    },
  );
  await routeConnectionSources(browser);
  const requests = await routePreview(browser, (request, index) =>
    index === 0
      ? previewOf(request)
      : { ok: false, reason: "needs_connection" },
  );
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Trakt history").tap();
  await expect(screen.getByText("The Godfather")).toBeVisible();

  await screen.getByRole("button", "Connected to Trakt. Disconnect").tap();
  await screen
    .getByRole("group", "Disconnect Trakt?")
    .getByRole("button", "Disconnect", { exact: true })
    .tap();
  await expect(
    screen.getByText(
      "This list needs your Trakt account. Connect Trakt on the Stremlist configure page.",
    ),
  ).toBeVisible();
  await expect(screen.getByText("The Godfather")).not.toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({
    accountKey: accountId,
    provider: "trakt",
    sourceRef: "me/history",
  });
});

const LOADING = "Reading the list on IMDb. A big list can take a few seconds.";
const MOVIES = previewOf({ displayMode: "movie" }).catalogs[0].titles;

function catalogsOf(
  request: PreviewRequest,
  rows: Record<string, { total: number; titles: PreviewTitle[] }>,
) {
  const types: CatalogPreviewRow["type"][] =
    request.displayMode === "split"
      ? ["movie", "series"]
      : [request.displayMode];
  const presets = [null, ...(request.catalogSettings?.presets ?? [])];
  return types.flatMap((type) =>
    presets.map((preset) => ({
      type,
      preset,
      ...(rows[`${type}:${preset ?? "main"}`] ?? { total: 0, titles: [] }),
    })),
  );
}

test("the first titles show while the rest of the List is still being read", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  let finish = () => {};
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString()));
    request.on("end", () => {
      const parsed: unknown = JSON.parse(body);
      if (!isPreviewRequest(parsed)) throw new Error("not a preview request");
      const catalogs = catalogsOf(parsed, {
        "movie:main": { total: 30, titles: MOVIES },
      });
      response.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Access-Control-Allow-Origin": "*",
      });
      const first = catalogs.map(({ type, preset, titles }) => ({
        type,
        preset,
        titles,
      }));
      response.write(`${JSON.stringify({ partial: true, catalogs: first })}\n`);
      finish = () => {
        const whole = previewOf(parsed, {
          titleCount: 30,
          typeCounts: { movie: 30, series: 0 },
          catalogs,
        });
        response.end(`${JSON.stringify(whole)}\n`);
      };
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    await browser.route(`${backend}/lists/preview`, (route) =>
      route.continue({ url: `http://127.0.0.1:${address.port}/` }),
    );
    await app.open(`/configure?account=${accountId}`);
    await screen.getByRole("button", "Preview Test catalog").tap();

    await expect(screen.getByText("The Godfather")).toBeVisible();
    await expect(screen.getByText("Loading the rest")).toBeVisible();
    await expect(screen.getByRole("heading", /^Movies$/)).toBeVisible();
    await expect(
      screen.getByText("This list has no TV shows", { exact: false }),
    ).not.toBeVisible();

    finish();
    await expect(
      screen.getByRole("heading", /^Movies\s*30 titles$/),
    ).toBeVisible();
    await expect(screen.getByText("Loading the rest")).not.toBeVisible();
    await expect(
      screen.getByText("This list has no TV shows", { exact: false }),
    ).toBeVisible();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the preview shows a loading state, then every Catalog with its empty hints", async ({
  app,
  browser,
  screen,
}) => {
  const submissions = await captureConfig(browser);
  let release = () => {};
  const firstAnswer = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: PreviewRequest[] = [];
  await browser.route(`${backend}/lists/preview`, async (route) => {
    const request = parseBody(route, isPreviewRequest);
    requests.push(request);
    if (requests.length === 1) await firstAnswer;
    const filtered = request.catalogSettings?.decade !== undefined;
    await route.fulfill({
      json: toJson(
        previewOf(request, {
          titleCount: 30,
          typeCounts: { movie: 30, series: 0 },
          catalogs: catalogsOf(request, {
            "movie:main": filtered
              ? { total: 0, titles: [] }
              : { total: 30, titles: MOVIES },
          }),
        }),
      ),
    });
  });
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(screen.getByText(LOADING)).toBeVisible();
  await expect(screen.getByText("The Godfather")).not.toBeVisible();
  release();

  await expect(
    screen.getByRole("heading", /^Movies\s*30 titles$/),
  ).toBeVisible();
  await expect(screen.getByText("+28")).toBeVisible();
  await expect(
    screen.getByText(
      "This list has no TV shows, so this catalog stays empty in Stremio. Set Show to Movies only in Settings to remove it.",
    ),
  ).toBeVisible();
  await expect(screen.getByText(LOADING)).not.toBeVisible();

  await openFilters(screen, browser);
  await screen.getByRole("checkbox", "Discover only", { exact: true }).tap();
  await expect(screen.getByText(NEEDS_REINSTALL)).toBeVisible();
  await screen.getByRole("checkbox", "Top rated", { exact: true }).tap();
  await expect
    .poll(() => requests.at(-1)?.catalogSettings)
    .toEqual({ presets: ["rated"] });
  await expect(
    screen.getByRole("heading", /^Movies · Top rated\s*0 titles$/),
  ).toBeVisible();
  await expect(
    screen.getByText("This catalog stays empty in Stremio.", { exact: true }),
  ).toBeVisible();

  await screen.getByRole("combobox", "Decade", { exact: true }).tap();
  await screen.getByRole("option", "1990s", { exact: true }).tap();
  await expect
    .poll(() => requests.at(-1)?.catalogSettings)
    .toEqual({ presets: ["rated"], decade: 1990 });
  await expect(
    screen.getByText(
      "No movie of this list matches its filters, so this catalog stays empty in Stremio.",
    ),
  ).toHaveCount(2);
  await expect(screen.getByText("The Godfather")).not.toBeVisible();
  await expect(screen.getByText(LOADING)).not.toBeVisible();
  expect(submissions).toHaveLength(0);
});

test("one Unresolved entry and Titles without details are explained", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  await routePreview(browser, (request) =>
    previewOf(request, {
      unresolved: {
        count: 1,
        notCheckedYet: 0,
        entries: [{ title: null, year: null, type: "series", url: null }],
      },
      withoutDetails: 1,
    }),
  );
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(
    screen.getByRole("heading", /^Titles not found\s*1$/),
  ).toBeVisible();
  await expect(
    screen.getByText(
      "Stremlist could not match this title with IMDb yet, so Stremio does not show it. Stremlist tries again at each refresh.",
    ),
  ).toBeVisible();
  await expect(screen.getByText("Title without a name")).toBeVisible();
  await expect(screen.getByText("TV show", { exact: true })).toBeVisible();
  await expect(
    screen.getByRole("link", "Open Title without a name"),
  ).not.toBeVisible();
  await expect(screen.getByRole("button", /^Show all/)).not.toBeVisible();
  await expect(
    screen.getByText(
      "1 title has no details yet, so Stremio does not show it. Stremlist tries again on the next refresh.",
    ),
  ).toBeVisible();
});

test("a Source list that did not answer offers Try again", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser);
  const requests = await routePreview(browser, (request, index) =>
    index === 0 ? { ok: false, reason: "unavailable" } : previewOf(request),
  );
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(
    screen.getByText("IMDb did not answer. Please try again in a moment."),
  ).toBeVisible();
  await screen.getByRole("button", "Try again").tap();
  await expect(screen.getByText("The Shawshank Redemption")).toBeVisible();
  await expect(
    screen.getByText("IMDb did not answer.", { exact: false }),
  ).not.toBeVisible();
  expect(requests).toHaveLength(2);
});

test("the Legacy alias view previews with the alias as its key", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser, legacyConfiguration, imdbUser);
  const requests = await routePreview(browser, (request) => previewOf(request));
  await app.open(`/configure?account=${imdbUser}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(screen.getByText("The Godfather")).toBeVisible();
  expect(requests).toEqual([
    { ...IMDB_REQUEST, accountKey: imdbUser, sourceRef: imdbUser },
  ]);
});

test(
  "the empty Catalog hint leads the user to the Show setting",
  { tags: ["agent"] },
  async ({ app, agent, browser, screen }) => {
    await holdToasts(browser);
    await fitConfigurePage(browser);
    const submissions = await captureConfig(browser);
    const requests = await routePreview(browser, (request) =>
      previewOf(request),
    );
    await app.open(`/configure?account=${accountId}`);
    await agent.act(
      "Open the preview of Test catalog. Its TV shows catalog stays empty: do what the preview says to remove that catalog, then save.",
      { maxModelCalls: 9 },
    );
    await expect(screen.getByText(SAVED_REINSTALL)).toBeVisible();
    await expect(
      screen.getByText("Update Stremio with your changes"),
    ).toBeVisible();
    expect(submissions.at(-1)?.lists[0]).toMatchObject({
      sourceRef: imdbUser,
      displayMode: "movie",
    });
    await expect.poll(() => requests.at(-1)?.displayMode).toBe("movie");
    await expect(screen.getByRole("heading", /^TV shows/)).not.toBeVisible();
  },
);

test("a mixed list shows the visible counts and a single more tile as watched titles change", async ({
  app,
  browser,
  screen,
}) => {
  await captureConfig(browser, {
    ...configuration,
    stremio: { email: "member@example.com" },
    lists: [{ ...configuration.lists[0], displayMode: "mixed" }],
  });
  await browser.route(`${backend}/${accountId}/stremio/update`, (route) =>
    route.fulfill({ json: { result: "unchanged" } }),
  );
  await routePreview(browser, (request) => {
    const hide = request.catalogSettings?.hideWatched;
    const preview = previewOf(request);
    const titles = preview.catalogs[0].titles;
    return {
      ...preview,
      titleCount: 26,
      typeCounts: { movie: 12, series: 14 },
      watched: hide
        ? {
            status: "ok",
            count: 7,
            examples: [
              {
                ...titles[0],
                id: "tt0076759",
                name: "A New Hope",
                releaseInfo: "1977",
              },
            ],
          }
        : undefined,
      catalogs: [
        {
          type: "mixed",
          preset: null,
          total: hide ? 19 : 26,
          typeCounts: hide
            ? { movie: 7, series: 12 }
            : { movie: 12, series: 14 },
          titles,
        },
      ],
    };
  });
  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Settings for Test catalog").tap();
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(
    screen.getByRole("heading", "12 movies · 14 TV shows"),
  ).toBeVisible();
  await screen.getByRole("radio", "Hide watched").tap();
  await expect(
    screen.getByRole("heading", "7 movies · 12 TV shows"),
  ).toBeVisible();
  await expect(screen.getByRole("button", /^View all/)).toHaveCount(0);
  await expect(
    screen.getByRole("button", "Show all 19 titles of this catalog"),
  ).toBeVisible();
  const hidden = screen.getByRole("button", "7 watched titles hidden");
  await hidden.tap();
  await expect(hidden).toBeExpanded();
  await expect(screen.getByText("A New Hope")).toBeVisible();
  await expect(screen.getByText("Movie · 1977")).toBeVisible();
  await screen.getByRole("radio", "Show all").tap();
  await expect(
    screen.getByRole("heading", "12 movies · 14 TV shows"),
  ).toBeVisible();
  await expect(hidden).toHaveCount(0);
});

test("clicking Refresh reloads an open list preview without closing it, and ignores closed or throttled refreshes", async ({
  app,
  browser,
  screen,
}) => {
  const secondList = {
    ...row,
    id: "00000000-0000-4000-8000-000000000009",
    sourceRef: "ls99887766",
    catalogTitle: "Closed list",
    position: 1,
  };
  const lists = [row, secondList];
  await captureConfig(browser, {
    ...configuration,
    lastFetchedAt: ago(10 * MINUTE),
    lists,
  });
  const addedMovie: PreviewTitle = {
    id: "tt0468569",
    type: "movie",
    name: "The Dark Knight",
    poster: null,
    releaseInfo: "2008",
  };
  const requests = await routePreview(browser, (request, index) => {
    const base = previewOf(request);
    if (index === 0) return base;
    const movies = [...base.catalogs[0].titles, addedMovie];
    return {
      ...base,
      titleCount: movies.length,
      typeCounts: { movie: movies.length, series: 0 },
      catalogs: [
        { type: "movie", preset: null, total: movies.length, titles: movies },
        { type: "series", preset: null, total: 0, titles: [] },
      ],
    };
  });
  let refreshes = 0;
  await browser.route(`${backend}/${accountId}/refresh`, async (route) => {
    refreshes += 1;
    const now = new Date().toISOString();
    await route.fulfill({
      json:
        refreshes === 1
          ? {
              ok: true,
              refreshed: 2,
              failed: 0,
              total: 2,
              lastFetchedAt: now,
              cooldownSeconds: 2,
              lists: toJson(lists),
            }
          : {
              ok: true,
              throttled: true,
              refreshed: 0,
              failed: 0,
              total: 0,
              lastFetchedAt: now,
              cooldownSeconds: 60,
            },
    });
  });

  await app.open(`/configure?account=${accountId}`);
  await screen.getByRole("button", "Preview Test catalog").tap();
  await expect(screen.getByText("The Shawshank Redemption")).toBeVisible();
  await expect(screen.getByText("The Dark Knight")).not.toBeVisible();
  expect(requests).toHaveLength(1);

  await screen.getByRole("button", "Refresh now").tap();
  await expect(screen.getByText("The Dark Knight")).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests.map((entry) => entry.sourceRef)).toEqual([
    imdbUser,
    imdbUser,
  ]);

  await expect(screen.getByRole("button", "Refresh now")).toBeEnabled();
  await screen.getByRole("button", "Refresh now").tap();
  await expect(screen.getByRole("button", /Refresh in \d+s/)).toBeDisabled();
  expect(refreshes).toBe(2);
  expect(requests).toHaveLength(2);
  await expect(screen.getByText("The Dark Knight")).toBeVisible();
});
