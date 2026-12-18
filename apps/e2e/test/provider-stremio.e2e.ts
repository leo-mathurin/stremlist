import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect } from "../integration-expect.js";
import { type Page, test } from "../integration-browser.js";
import { WATCH_SOURCES } from "@stremlist/shared/catalog-settings";
import type { ProviderId } from "@stremlist/shared/providers";
import { FRONTEND_URL, SUPABASE_URL } from "../env.js";
import type { Api } from "../helpers/api.js";
import { asInput, hasAccountId, listInput, ok } from "../helpers/api.js";
import {
  configureUrl,
  saveButton,
  SAVE_NEW,
  saveConfigure,
  SAVED_REINSTALL,
} from "../helpers/configure.js";
import {
  clearResolverCache,
  getWatchRows,
  getSyncStatusRows,
  resetDb,
  seedAccount,
  seedAccountWithLists,
  seedConnection,
  seedDetectionHistory,
  seedStremioLink,
} from "../helpers/db.js";
import { CATALOG_TITLES, seedCatalog } from "../helpers/catalog.fixture.js";
import { CATALOG_FIXTURE_USER } from "../helpers/test-data.js";
import {
  type FakeStremio,
  LAST_WATCHED,
  movie,
  series,
} from "../helpers/fake-stremio.js";
import type { FixtureBackend } from "../helpers/fixture-backend.js";
import { startFixtureBackend } from "../helpers/fixture-backend.js";
import { parsed } from "../helpers/json.js";
import { routePageTo } from "../helpers/page-backend.js";
import { ageFirstMoviePage, getCacheObjectKeys } from "../helpers/r2.js";
import {
  discoverItemTitles,
  discoverUrl,
  installAddon,
} from "../helpers/stremio.js";

let backend: FixtureBackend;
let dir: string;
let stremioFile: string;

const MOVIE = {
  id: "tt0111161",
  type: "movie",
  name: "The Shawshank Redemption",
};
const SERIES = { id: "tt0903747", type: "series", name: "Breaking Bad" };

test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "stremlist-catalog-"));
  stremioFile = join(dir, "stremio.json");
  backend = await startFixtureBackend("./provider.fixture.ts", {
    E2E_WATCH_STREMIO: stremioFile,
    LETTERBOXD_MAX_RPS: "40",
  });
});
test.afterAll(async () => {
  try {
    await backend?.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.beforeEach(async () => {
  await resetDb();
  backend.clearRequests();
  await clearResolverCache("senscritique", ["101", "202"]);
  await clearResolverCache("letterboxd", ["film:101", "film:202"]);
});

function byCodeUnits(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function expectListInStremio(
  api: Api,
  accountKey: string,
  listId: string,
) {
  const manifest = await api.getManifest(accountKey);
  expect(manifest.behaviorHints.configurationRequired).toBe(false);
  const own = manifest.catalogs.filter((catalog) =>
    catalog.id.startsWith(`wl-${listId}-`),
  );
  expect(
    own
      .map((catalog) => [catalog.type, catalog.id])
      .sort((a, b) => byCodeUnits(a.join(), b.join())),
  ).toEqual([
    ["movie", `wl-${listId}-movie`],
    ["series", `wl-${listId}-series`],
  ]);
  for (const catalog of own) {
    expect(catalog.name).toMatch(/^Stremlist/);
    const { status, metas } = await api.getCatalog(
      accountKey,
      catalog.type,
      catalog.id,
    );
    expect(status).toBe(200);
    expect(metas.map(({ id, type, name }) => ({ id, type, name }))).toEqual([
      catalog.type === "movie" ? MOVIE : SERIES,
    ]);
  }
  return { movie: `wl-${listId}-movie`, series: `wl-${listId}-series` };
}

async function expectMetaAndStreams(api: Api, accountKey: string) {
  const manifest = await api.getManifest(accountKey);
  const resources = manifest.resources.map((resource) =>
    typeof resource === "string" ? resource : resource.name,
  );
  expect(resources).toEqual(["catalog", "meta"]);

  const movie = await api.getMeta(accountKey, "movie", MOVIE.id);
  expect(movie.status).toBe(200);
  expect(movie.meta).toMatchObject({ id: MOVIE.id, name: MOVIE.name });
  expect((await api.getMeta(accountKey, "series", SERIES.id)).meta).toBeNull();
  expect(
    (await api.getMeta(accountKey, "movie", "tt9999999999")).meta,
  ).toBeNull();

  for (const title of [MOVIE, SERIES]) {
    expect(ok(await api.getStreams(accountKey, title.type, title.id))).toEqual({
      streams: [],
      cacheMaxAge: 0,
    });
  }
}

const EVERY_PROVIDER: [ProviderId, string, string][] = [
  ["trakt", "users/fixture-user/watchlist", "Trakt watchlist"],
  ["trakt", "trending", "Trakt trending"],
  ["trakt", "users/fixture-user/ratings", "Trakt ratings"],
  ["trakt", "watched", "Trakt most watched"],
  ["simkl", "me/plantowatch", "Simkl plan to watch"],
  ["mdblist", "lists/4242", "MDBList weekend"],
  ["justwatch", "tl-us-11111111-2222-4333-8444-555555555555", "JustWatch"],
  ["senscritique", "users/fixture-user/wishes", "SensCritique"],
  ["senscritique", "users/fixture-user/done", "SensCritique watched"],
  ["letterboxd", "users/fixture_user/watchlist", "Letterboxd"],
];

async function seedEveryProvider(displayMode: "split" | "mixed" = "split") {
  const accountId = await seedAccount();
  await seedConnection(accountId, "simkl");
  await seedConnection(accountId, "mdblist");
  ok(
    await backend.api.postConfig(
      accountId,
      EVERY_PROVIDER.map(([provider, sourceRef, catalogTitle]) =>
        listInput(provider, sourceRef, { catalogTitle, displayMode }),
      ),
    ),
  );
  const { lists } = ok(await backend.api.getConfig(accountId));
  expect(lists.map((list) => [list.provider, list.sourceRef])).toEqual(
    EVERY_PROVIDER.map(([provider, sourceRef]) => [provider, sourceRef]),
  );
  return { accountId, lists };
}

test(
  "Stremio reads the Catalogs, meta and streams of a List of every Provider",
  { tags: ["local"] },
  async () => {
    const { accountId, lists } = await seedEveryProvider();
    for (const list of lists) {
      await expectListInStremio(backend.api, accountId, list.id);
    }
    await expectMetaAndStreams(backend.api, accountId);
  },
);

test(
  "each provider keeps the native movie and series IDs in one mixed catalog",
  { tags: ["local"] },
  async () => {
    const { accountId, lists } = await seedEveryProvider("mixed");
    const { catalogs } = await backend.api.getManifest(accountId);
    expect(catalogs).toMatchObject(
      lists.map(({ id }) => ({ id: `wl-${id}-mixed`, type: "mixed" })),
    );
    for (const { id } of catalogs) {
      const { metas } = await backend.api.getCatalog(accountId, "mixed", id);
      expect(
        metas
          .map(({ id, type, name }) => ({ id, type, name }))
          .sort((a, b) => byCodeUnits(a.type, b.type)),
      ).toEqual([MOVIE, SERIES]);
    }
  },
);

test(
  "a Letterboxd catalog loads through the local PostgreSQL connection",
  { tags: ["local"] },
  async () => {
    test.skip(
      SUPABASE_URL !== "http://127.0.0.1:54321",
      "Requires the disposable Supabase CLI stack",
    );
    const sql = await startFixtureBackend("./provider.fixture.ts", {
      SUPABASE_SQL_URL:
        "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
    });
    try {
      const account = await seedAccount();
      const list = listInput("letterboxd", "users/fixture_user/watchlist", {
        displayMode: "split",
      });
      ok(await sql.api.postConfig(account, [list]));
      const { lists } = ok(await sql.api.getConfig(account));
      await expectListInStremio(sql.api, account, lists[0].id);
      await expectMetaAndStreams(sql.api, account);
    } finally {
      await sql.stop();
    }
  },
);

const HOME_LINKS: [ProviderId, string, string][] = [
  [
    "trakt",
    "https://trakt.tv/users/fixture-user/watchlist",
    "users/fixture-user/watchlist",
  ],
  [
    "justwatch",
    "https://www.justwatch.com/us/lists/tl-us-11111111-2222-4333-8444-555555555555",
    "tl-us-11111111-2222-4333-8444-555555555555",
  ],
  [
    "senscritique",
    "https://www.senscritique.com/fixture-user/collection?action=WISH",
    "users/fixture-user/wishes",
  ],
  [
    "letterboxd",
    "https://letterboxd.com/fixture_user/watchlist/",
    "users/fixture_user/watchlist",
  ],
];

for (const [provider, link, sourceRef] of HOME_LINKS) {
  test(
    `a ${provider} link pasted on Home is saved and served to Stremio`,
    { tags: ["local"] },
    async ({ page }) => {
      await routePageTo(page, backend.url);
      await page.goto(FRONTEND_URL);
      await page.getByLabel("Paste a link to a watchlist or list").fill(link);
      await page.getByRole("button", { name: "Add this list" }).click();
      await expect(page).toHaveURL(`${FRONTEND_URL}/configure`);

      const save = saveButton(page, SAVE_NEW);
      await expect(save).toBeEnabled();
      const created = page.waitForResponse(
        (res) =>
          res.url().endsWith("/accounts") && res.request().method() === "POST",
      );
      await save.click();
      const response = await created;
      expect(response.status()).toBe(200);
      const { accountId } = parsed(
        await response.json(),
        hasAccountId,
        "the save answer",
      );
      await expect(page).toHaveURL(configureUrl(accountId));

      const { lists } = ok(await backend.api.getConfig(accountId));
      expect(lists).toMatchObject([{ provider, sourceRef }]);
      await expectListInStremio(backend.api, accountId, lists[0].id);
      await expectMetaAndStreams(backend.api, accountId);

      await page.reload();
      await expect(page).toHaveURL(configureUrl(accountId));
      await expect(
        page.getByRole("button", { name: /^Settings for / }),
      ).toHaveCount(1);
    },
  );
}

test(
  "Stremio Web shows the Catalogs of every Provider",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { accountId, lists } = await seedEveryProvider();
    const manifestUrl = `${backend.url}/${accountId}/manifest.json`;
    const catalogs = [];
    for (const list of lists) {
      catalogs.push(await expectListInStremio(backend.api, accountId, list.id));
    }

    await installAddon(page, manifestUrl);
    for (const [index, ids] of catalogs.entries()) {
      for (const [type, title] of [
        ["movie", MOVIE],
        ["series", SERIES],
      ] as const) {
        await page.goto(discoverUrl(manifestUrl, type, ids[type]));
        await expect
          .poll(
            async () =>
              (await discoverItemTitles(page)).filter((name) =>
                [MOVIE.name, SERIES.name].includes(name),
              ),
            {
              message: `${lists[index].provider} ${lists[index].sourceRef} ${type}`,
            },
          )
          .toEqual([title.name]);
      }
    }
  },
);

async function seedMixedSource(displayMode: "split" | "mixed") {
  const accountId = await seedAccount();
  ok(
    await backend.api.postConfig(accountId, [
      listInput("trakt", "users/fixture-user/watchlist", {
        catalogTitle: "Weekend",
        displayMode,
        sortOption: "title-asc",
      }),
    ]),
  );
  const { lists } = ok(await backend.api.getConfig(accountId));
  return {
    accountId,
    listId: lists[0].id,
    catalogId: `wl-${lists[0].id}-mixed`,
  };
}

test(
  "Configure combines movies and shows and saves one sorted catalog",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedMixedSource("split");
    await routePageTo(page, backend.url);
    await page.goto(configureUrl(accountId));
    const settings = page.getByRole("button", { name: "Settings for Weekend" });
    await settings.click();
    await page.getByRole("button", { name: "Preview Weekend" }).click();
    await expect(
      page.getByRole("region", { name: /^(Movies|TV shows) 1 title$/ }),
    ).toHaveCount(2);
    const together = page.getByRole("radio", { name: "Together" });
    await together.check();
    await expect(
      page.getByRole("region", { name: "1 movie · 1 TV show" }),
    ).toBeVisible();
    await saveConfigure(page, { message: SAVED_REINSTALL });
    await page.reload();
    await settings.click();
    await expect(together).toBeChecked();
    const { catalogs } = await backend.api.getManifest(accountId);
    expect(catalogs).toMatchObject([{ id: catalogId, type: "mixed" }]);
    const { metas } = await backend.api.getCatalog(
      accountId,
      "mixed",
      catalogId,
    );
    expect(metas).toMatchObject([SERIES, MOVIE]);
  },
);

test(
  "Stremio Web opens a mixed catalog with native movie and series links",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedMixedSource("mixed");
    const url = `${backend.url}/${accountId}/manifest.json`;
    await installAddon(page, url);
    await page.goto(discoverUrl(url, "mixed", catalogId));
    for (const title of [SERIES, MOVIE]) {
      await expect(
        page
          .locator(
            `a[data-index][href="#/detail/${title.type}/${title.id}"]:visible`,
          )
          .first(),
      ).toBeVisible();
    }
  },
);

async function linkStremio(
  accountId: string,
  library: FakeStremio["library"],
  unavailable = false,
) {
  const authKey = "fixture-" + accountId;
  const state: FakeStremio = {
    authKey,
    trakt: true,
    unavailable,
    library,
    addons: [
      {
        transportUrl: `${backend.url}/${accountId}/manifest.json`,
        manifest: { id: "com.stremlist.test", resources: [] },
      },
    ],
  };
  writeFileSync(stremioFile, JSON.stringify(state));
  await seedStremioLink(accountId, authKey);
  return state;
}

async function openWatchSettings(page: Page, accountId: string) {
  await routePageTo(page, backend.url);
  await page.goto(configureUrl(accountId));
  await page.getByRole("button", { name: "Settings for Weekend" }).click();
  await page.getByRole("button", { name: "Preview Weekend" }).click();
}

test(
  "Hide watched keeps only the unfinished show in each provider’s mixed catalog",
  { tags: ["local"] },
  async () => {
    const { accountId, lists } = await seedEveryProvider("mixed");
    await linkStremio(accountId, [
      movie(MOVIE.id, 1, LAST_WATCHED),
      series([1, 2], LAST_WATCHED),
    ]);
    ok(
      await backend.api.postConfig(
        accountId,
        asInput(lists).map((list) => ({
          ...list,
          catalogSettings: { hideWatched: true },
        })),
      ),
    );
    for (const { id, provider, sourceRef } of lists) {
      const { status, metas } = await backend.api.getCatalog(
        accountId,
        "mixed",
        `wl-${id}-mixed`,
      );
      expect(status).toBe(200);
      expect(metas, `${provider} ${sourceRef}`).toMatchObject([SERIES]);
    }
  },
);

test(
  "Trakt alone hides a movie logged outside Stremio on every provider's catalog",
  { tags: ["local"] },
  async () => {
    const { accountId, lists } = await seedEveryProvider("mixed");
    await seedConnection(accountId, "trakt", { accessToken: "history-access" });
    ok(
      await backend.api.postConfig(
        accountId,
        asInput(lists).map((list) => ({
          ...list,
          catalogSettings: { hideWatched: ["trakt"] },
        })),
      ),
    );
    for (const { id, provider, sourceRef } of lists) {
      const result = await backend.api.getCatalog(
        accountId,
        "mixed",
        `wl-${id}-mixed`,
      );
      expect(result.metas, `${provider} ${sourceRef}`).toMatchObject([SERIES]);
    }
    expect(
      backend.requests((u) => u.pathname.startsWith("/api/datastore")),
    ).toEqual([]);
  },
);

async function seedHistories(accountId: string) {
  for (const provider of ["trakt", "simkl", "mdblist"] as const)
    await seedConnection(accountId, provider, {
      accessToken: provider === "simkl" ? "history-episodes" : "history-access",
    });
  await linkStremio(accountId, [series([1], LAST_WATCHED)]);
}

test(
  "split catalogs and search use only the selected histories for every combination",
  { tags: ["local"] },
  async () => {
    const { accountId, listId } = await seedMixedSource("split");
    await seedHistories(accountId);
    const [list] = asInput(ok(await backend.api.getConfig(accountId)).lists);
    const catalog = async (type: "movie" | "series", search?: string) =>
      (
        await backend.api.getCatalog(accountId, type, `wl-${listId}-${type}`, {
          search,
        })
      ).metas;
    for (let mask = 0; mask < 2 ** WATCH_SOURCES.length; mask++) {
      const sources = WATCH_SOURCES.filter((_, index) => mask & (1 << index));
      ok(
        await backend.api.postConfig(accountId, [
          {
            ...list,
            catalogSettings: sources.length
              ? { hideWatched: sources }
              : undefined,
          },
        ]),
      );
      const movieSeen =
        sources.includes("trakt") || sources.includes("mdblist");
      const caughtUp =
        sources.includes("stremio") &&
        sources.includes("simkl") &&
        sources.includes("mdblist");
      const label = sources.join("+") || "Show all";
      expect(await catalog("movie"), label).toMatchObject(
        movieSeen ? [] : [MOVIE],
      );
      expect(await catalog("series", "Breaking"), label).toMatchObject(
        caughtUp ? [] : [SERIES],
      );
    }
  },
);

test(
  "Hide watched combines four histories, deduplicates movies and drops disconnected sources",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedMixedSource("mixed");
    await seedHistories(accountId);
    await openWatchSettings(page, accountId);
    await page.getByRole("radio", { name: "Hide watched" }).check();
    const menu = page.getByRole("button", { name: /^Use watch history from/ });
    await menu.click();
    for (const name of ["Trakt", "Simkl", "MDBList"])
      await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByText("You’re all caught up")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "2 watched titles hidden" }),
    ).toBeVisible();
    await saveConfigure(page);
    const catalog = () => backend.api.getCatalog(accountId, "mixed", catalogId);
    expect((await catalog()).metas).toEqual([]);
    const saved = ok(await backend.api.getConfig(accountId)).lists[0];
    expect(saved.catalogSettings?.hideWatched).toEqual([
      "stremio",
      "trakt",
      "simkl",
      "mdblist",
    ]);
    expect(
      backend
        .requests((u) => u.pathname.startsWith("/sync/"))
        .every((r) => r.method === "GET"),
    ).toBe(true);
    expect(await getWatchRows(accountId)).toEqual({
      tracking: null,
      reads: [],
      writes: [],
    });
    ok(await backend.api.disconnect(accountId, "mdblist"));
    await page.reload();
    await page.getByRole("button", { name: "Settings for Weekend" }).click();
    await page.getByRole("button", { name: "Preview Weekend" }).click();
    await expect(
      page.getByText("Could not read MDBList.", { exact: false }),
    ).toBeVisible();
    expect((await catalog()).metas).toMatchObject([SERIES]);
    await menu.click();
    await page.getByRole("menuitemcheckbox", { name: /MDBList/ }).click();
    await page
      .getByRole("menuitemcheckbox", { name: "Trakt", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await saveConfigure(page);
    expect((await catalog()).metas).toMatchObject([SERIES, MOVIE]);
  },
);

test(
  "Simkl works without Stremio and a failed Trakt read does not undo its filter",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedMixedSource("mixed");
    await seedConnection(accountId, "simkl", { accessToken: "history-access" });
    await openWatchSettings(page, accountId);
    await page.getByRole("radio", { name: "Hide watched" }).check();
    await expect(
      page.getByText(/We use your Simkl watch history/),
    ).toBeVisible();
    await saveConfigure(page);
    const catalog = () => backend.api.getCatalog(accountId, "mixed", catalogId);
    expect((await catalog()).metas).toMatchObject([SERIES]);
    await seedConnection(accountId, "trakt", { accessToken: "history-outage" });
    await page.reload();
    await page.getByRole("button", { name: "Settings for Weekend" }).click();
    await page.getByRole("button", { name: "Preview Weekend" }).click();
    await page
      .getByRole("button", { name: "Use watch history from Simkl" })
      .click();
    await page
      .getByRole("menuitemcheckbox", { name: "Trakt", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await expect(page.getByText(/Could not read Trakt/)).toBeVisible();
    await saveConfigure(page);
    expect((await catalog()).metas).toMatchObject([SERIES]);
    await page.getByRole("radio", { name: "Show all" }).check();
    await saveConfigure(page);
    expect((await catalog()).metas).toMatchObject([SERIES, MOVIE]);
  },
);

test(
  "Hide watched persists on a mixed Trakt list, keeps unfinished shows and clears with Show all",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedMixedSource("mixed");
    await linkStremio(accountId, [
      movie(MOVIE.id, 1, LAST_WATCHED),
      series([1, 2], LAST_WATCHED),
    ]);
    await openWatchSettings(page, accountId);
    const hide = page.getByRole("radio", { name: "Hide watched" });
    await hide.check();
    await expect(
      page.getByRole("region", { name: "0 movies · 1 TV show" }),
    ).toBeVisible();
    const hidden = page.getByRole("button", { name: "1 watched title hidden" });
    await hidden.click();
    await expect(page.getByText(MOVIE.name, { exact: true })).toBeVisible();
    await hidden.click();
    await expect(page.getByText(MOVIE.name, { exact: true })).not.toBeVisible();
    const catalog = (search?: string) =>
      backend.api.getCatalog(accountId, "mixed", catalogId, { search });
    expect((await catalog()).metas).toMatchObject([SERIES, MOVIE]);
    await saveConfigure(page);
    await page.reload();
    await page.getByRole("button", { name: "Settings for Weekend" }).click();
    await expect(hide).toBeChecked();
    expect((await catalog()).metas).toMatchObject([SERIES]);
    expect(await catalog("Shawshank")).toEqual({ status: 200, metas: [] });
    await page.getByRole("radio", { name: "Show all" }).check();
    await saveConfigure(page);
    expect((await catalog()).metas).toMatchObject([SERIES, MOVIE]);
    expect(await getWatchRows(accountId)).toEqual({
      tracking: null,
      reads: [],
      writes: [],
    });
  },
);

test(
  "a caught-up show and a watched movie leave both split catalogs empty until Stremio disconnects",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, listId } = await seedMixedSource("split");
    await linkStremio(accountId, [
      movie(MOVIE.id, 1, LAST_WATCHED),
      series([1, 2, 3], LAST_WATCHED),
    ]);
    await openWatchSettings(page, accountId);
    await page.getByRole("radio", { name: "Hide watched" }).check();
    await expect(page.getByText("You’re all caught up")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "2 watched titles hidden" }),
    ).toBeVisible();
    await saveConfigure(page);
    const catalog = (type: string) =>
      backend.api.getCatalog(accountId, type, `wl-${listId}-${type}`);
    for (const type of ["movie", "series"])
      expect(await catalog(type)).toEqual({ status: 200, metas: [] });
    const result = await fetch(`${backend.url}/${accountId}/stremio`, {
      method: "DELETE",
    });
    expect(result.status).toBe(200);
    await page.reload();
    await page.getByRole("button", { name: "Settings for Weekend" }).click();
    await expect(
      page.getByText("Reconnect to hide watched titles again."),
    ).toBeVisible();
    await expect(
      page
        .getByRole("button", { name: "Connect Stremio", exact: true })
        .first(),
    ).toBeVisible();
    expect((await catalog("movie")).metas).toMatchObject([MOVIE]);
    expect((await catalog("series")).metas).toMatchObject([SERIES]);
  },
);

test(
  "an unavailable Stremio library leaves the preview and saved catalog visible",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedMixedSource("mixed");
    const state = await linkStremio(
      accountId,
      [movie(MOVIE.id, 1, LAST_WATCHED)],
      true,
    );
    await openWatchSettings(page, accountId);
    await page.getByRole("radio", { name: "Hide watched" }).check();
    await expect(
      page.getByText(
        "Stremio is unavailable. Watched titles are visible for now.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "1 movie · 1 TV show" }),
    ).toBeVisible();
    await saveConfigure(page);
    const catalog = () => backend.api.getCatalog(accountId, "mixed", catalogId);
    expect((await catalog()).metas).toMatchObject([SERIES, MOVIE]);

    writeFileSync(
      stremioFile,
      JSON.stringify({ ...state, unavailable: false }),
    );
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(
      page.getByRole("button", { name: "1 watched title hidden" }),
    ).toBeVisible();
    expect((await catalog()).metas).toMatchObject([SERIES]);
  },
);

async function pagedCatalog() {
  const username = `fixture_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const {
    accountId,
    listIds: [id],
  } = await seedAccountWithLists([
    {
      provider: "letterboxd",
      sourceRef: `users/${username}/lists/paged`,
      catalogTitle: "Pagination",
      displayMode: "movie",
    },
  ]);
  return {
    accountId,
    listId: id,
    catalogId: `wl-${id}-movie`,
    manifestUrl: `${backend.url}/${accountId}/manifest.json`,
  };
}

const filmNames = Array.from(
  { length: 215 },
  (_, i) => `Film ${String(i + 1).padStart(3, "0")}`,
);

test(
  "Stremio reads Letterboxd pages only as requested and preserves offsets",
  { tags: ["local"] },
  async () => {
    const { accountId, catalogId } = await pagedCatalog();
    for (const [index, skip] of [0, 100, 200, 215, 100, 0].entries()) {
      const result = await backend.api.getCatalog(
        accountId,
        "movie",
        catalogId,
        { skip },
      );
      expect(result.status).toBe(200);
      expect(result.metas.map((meta) => meta.name)).toEqual(
        filmNames.slice(skip, skip + 100),
      );
      if (index === 0) {
        expect(
          (await backend.api.getMeta(accountId, "movie", result.metas[0].id))
            .meta,
        ).toMatchObject({ name: filmNames[0] });
      }
      if (index < 3) {
        expect(
          backend.requests((url) => url.hostname === "letterboxd.com"),
        ).toHaveLength(index + 1);
        expect(
          backend.requests((url) => url.hostname === "api.graphql.imdb.com"),
        ).toHaveLength(index + 1);
      }
    }
  },
);

test(
  "reuses a saved first page without changing sync state or later pages",
  { tags: ["local"] },
  async () => {
    const { accountId, catalogId, listId } = await pagedCatalog();
    const first = await backend.api.getCatalog(accountId, "movie", catalogId);
    expect(first.metas.map((meta) => meta.name)).toEqual(
      filmNames.slice(0, 100),
    );
    await expect
      .poll(() => getCacheObjectKeys(listId))
      .toContain(`watchlists/${listId}/first-movie.json`);
    await ageFirstMoviePage(listId, 65_000);
    const repeated = await backend.api.getCatalog(
      accountId,
      "movie",
      catalogId,
    );
    expect(repeated.metas).toEqual(first.metas);
    expect(await getSyncStatusRows(listId)).toEqual([]);
    backend.clearRequests();
    expect(
      (await backend.api.getCatalog(accountId, "movie", catalogId)).metas,
    ).toEqual(first.metas);
    expect(
      backend.requests((u) => u.hostname === "letterboxd.com"),
    ).toHaveLength(0);
    const second = await backend.api.getCatalog(accountId, "movie", catalogId, {
      skip: 100,
    });
    expect(second.metas.map((meta) => meta.name)).toEqual(
      filmNames.slice(100, 200),
    );
  },
);

test(
  "New titles hides watched detections without filtering the source catalog",
  { tags: ["local"] },
  async ({ page }) => {
    const [seen, unseen] = CATALOG_TITLES;
    const { accountId, catalogId } = await seedCatalog([seen, unseen]);
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 86400000).toISOString();
    await seedDetectionHistory(
      accountId,
      { provider: "imdb", sourceRef: CATALOG_FIXTURE_USER },
      { baselineAt: daysAgo(5), lastSyncAt: daysAgo(1) },
      [seen, unseen].map(({ id }) => ({ imdbId: id, detectedAt: daysAgo(2) })),
    );
    await linkStremio(accountId, [movie(seen.id, 1, LAST_WATCHED)]);
    await routePageTo(page, backend.url);
    await page.goto(configureUrl(accountId));
    await page.getByRole("button", { name: "Add New titles" }).click();
    const row = page.getByTestId("new-titles-row");
    await row
      .getByRole("button", { name: "Settings for Stremlist New titles" })
      .click();
    await row.getByRole("radio", { name: "Hide watched" }).check();
    await expect(
      row.getByRole("button", { name: "1 watched title hidden" }),
    ).toBeVisible();
    await expect(row.getByRole("link", { name: /on IMDb/ })).toHaveAttribute(
      "href",
      `https://www.imdb.com/title/${unseen.id}/`,
    );
    await saveButton(page).click();
    await expect(
      page.getByRole("button", { name: "Stremio updated" }),
    ).toBeVisible();
    const ids = async (id: string) =>
      (await backend.api.getCatalog(accountId, "movie", id)).metas
        .map((meta) => meta.id)
        .sort();
    expect(await ids("new-titles-movie")).toEqual([unseen.id]);
    expect(await ids(catalogId)).toEqual([seen.id, unseen.id]);
  },
);

test(
  "Stremio Web loads the next Letterboxd page on scroll",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { manifestUrl, catalogId } = await pagedCatalog();
    await installAddon(page, manifestUrl);
    await page.goto(discoverUrl(manifestUrl, "movie", catalogId));
    const links = page.locator('a[href^="#/detail/"][title^="Film "]');
    for (const count of [100, 200, 215]) {
      await expect(links).toHaveCount(count);
      expect(
        await links.evaluateAll((items) =>
          items.map((item) => item.getAttribute("title")),
        ),
      ).toEqual(filmNames.slice(0, count));
      if (count < filmNames.length) {
        const response = page.waitForResponse(
          (res) =>
            res.url().includes(`/catalog/movie/${catalogId}/`) &&
            res.url().includes(`skip=${count}`),
        );
        await links.nth(count - 45).scrollIntoViewIfNeeded();
        await links.nth(count - 20).scrollIntoViewIfNeeded();
        await links.last().hover();
        await page.mouse.wheel(0, 800);
        expect((await response).status()).toBe(200);
      }
    }
    await links.last().scrollIntoViewIfNeeded();
    await expect(links.last()).toBeInViewport();
  },
);
