import { expect } from "../integration-expect.js";
import { test } from "../integration-browser.js";
import { addonManifestUrl } from "../env.js";
import {
  getCatalog,
  getConfig,
  listInput,
  postConfig,
} from "../helpers/api.js";
import {
  resetDb,
  seedAccountWithLists,
  seedImdbAccount,
} from "../helpers/db.js";
import { present } from "../helpers/json.js";
import {
  discoverItemTitles,
  discoverUrl,
  installAddon,
  uninstallAddon,
} from "../helpers/stremio.js";
import {
  PRIVATE_USER,
  PUBLIC_USER,
  PUBLIC_USER_2,
  UNKNOWN_USER,
} from "../helpers/test-data.js";

test.beforeEach(resetDb);

test(
  "watchlist catalog renders in Discover, in catalog order",
  { tags: ["live-smoke"] },
  async ({ page }) => {
    const { accountId, listId } = await seedImdbAccount();
    const manifestUrl = addonManifestUrl(accountId);
    const catalogId = `wl-${listId}-movie`;
    const { metas } = await getCatalog(accountId, "movie", catalogId);
    expect(metas.length).toBeGreaterThan(0);

    await installAddon(page, manifestUrl);
    await page.goto(discoverUrl(manifestUrl, "movie", catalogId));

    const rendered = await discoverItemTitles(page);
    expect(rendered.length).toBeGreaterThan(0);
    const expected = metas.map((meta) => meta.name);
    expect(rendered.slice(0, Math.min(5, expected.length))).toEqual(
      expected.slice(0, Math.min(5, rendered.length)),
    );
  },
);

test(
  "sort option changes reorder the catalog without reinstalling",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { accountId, listId } = await seedImdbAccount();
    const manifestUrl = addonManifestUrl(accountId);
    const catalogId = `wl-${listId}-movie`;
    await getCatalog(accountId, "movie", catalogId);
    await installAddon(page, manifestUrl);

    await postConfig(accountId, [
      listInput("imdb", PUBLIC_USER, { id: listId, sortOption: "title-asc" }),
    ]);
    const { metas } = await getCatalog(accountId, "movie", catalogId);
    const expected = metas.map((meta) => meta.name);
    expect(expected).toEqual([...expected].sort((a, b) => a.localeCompare(b)));

    await page.goto(discoverUrl(manifestUrl, "movie", catalogId));
    const rendered = await discoverItemTitles(page);
    expect(rendered.slice(0, Math.min(5, expected.length))).toEqual(
      expected.slice(0, Math.min(5, rendered.length)),
    );
  },
);

test(
  "built-in chart catalog renders after a reinstall",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { accountId, listId } = await seedImdbAccount();
    const manifestUrl = addonManifestUrl(accountId);
    await installAddon(page, manifestUrl);

    await postConfig(accountId, [
      listInput("imdb", PUBLIC_USER, { id: listId }),
      listInput("imdb", "imdb:box-office", { displayMode: "movie" }),
    ]);
    const { body } = await getConfig(accountId);
    const chart = body.lists.find(
      (list) => list.sourceRef === "imdb:box-office",
    );
    expect(chart).toBeDefined();
    const catalogId = `wl-${present(chart, "the chart List").id}-movie`;
    const { metas } = await getCatalog(accountId, "movie", catalogId);
    expect(metas.length).toBeGreaterThan(0);

    await uninstallAddon(page, manifestUrl);
    await installAddon(page, manifestUrl);
    await page.goto(discoverUrl(manifestUrl, "movie", catalogId));

    const rendered = await discoverItemTitles(page);
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered[0]).toBe(metas[0].name);
  },
);

test(
  "catalog rows appear on the Board",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { accountId, listId } = await seedImdbAccount();
    const manifestUrl = addonManifestUrl(accountId);
    await postConfig(accountId, [
      listInput("imdb", PUBLIC_USER, { id: listId, catalogTitle: "E2E QA" }),
    ]);
    await getCatalog(accountId, "movie", `wl-${listId}-movie`);

    await installAddon(page, manifestUrl);
    await page.goto("https://web.stremio.com/#/");
    await expect(
      page.getByText("Stremlist E2E QA", { exact: false }).first(),
    ).toBeAttached({ timeout: 30_000 });
  },
);

for (const [title, sourceRef, card] of [
  [
    "broken watchlist shows the informational card in Stremio",
    UNKNOWN_USER,
    "IMDb could not find this watchlist",
  ],
  [
    "private watchlist shows the private card in Stremio",
    PRIVATE_USER,
    "This IMDb watchlist is private",
  ],
] as const) {
  test(title, { tags: ["live-regression"] }, async ({ page }) => {
    const { accountId, listId } = await seedImdbAccount(sourceRef);
    const manifestUrl = addonManifestUrl(accountId);
    await installAddon(page, manifestUrl);
    await page.goto(discoverUrl(manifestUrl, "movie", `wl-${listId}-movie`));
    await expect(page.getByText(card, { exact: false }).first()).toBeVisible();
  });
}

test(
  "Discover only hides a List on Home but keeps it in the Discover menu",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const {
      accountId,
      listIds: [hidden, visible],
    } = await seedAccountWithLists([
      {
        sourceRef: PUBLIC_USER,
        catalogTitle: "Discover QA",
        sortOption: "title-asc",
        catalogSettings: { discoverOnly: true, presets: ["rated"] },
      },
      { sourceRef: PUBLIC_USER_2, catalogTitle: "Home QA" },
    ]);
    const manifestUrl = addonManifestUrl(accountId);
    const catalogId = `wl-${hidden}-movie`;
    const { metas } = await getCatalog(accountId, "movie", catalogId);
    expect(metas.length).toBeGreaterThan(1);
    await installAddon(page, manifestUrl);
    await page.goto("https://web.stremio.com/#/");
    await expect(
      page.getByText("Stremlist Home QA - Movie", { exact: true }).first(),
    ).toBeVisible({ timeout: 30000 });
    await expect(page.getByText(/Stremlist Discover QA/)).toHaveCount(0);
    await page.goto(discoverUrl(manifestUrl, "movie", `wl-${visible}-movie`));
    await page.getByText("Stremlist Home QA", { exact: true }).click();
    const menu = page.getByRole("listbox");
    await expect(
      menu.getByText("Stremlist Discover QA · Top rated", { exact: true }),
    ).toBeVisible();
    const response = page.waitForResponse((res) =>
      res.url().endsWith(`/catalog/movie/${catalogId}/genre=All.json`),
    );
    await menu.getByText("Stremlist Discover QA", { exact: true }).click();
    expect((await response).status()).toBe(200);
    const rendered = await discoverItemTitles(page);
    expect(rendered.slice(0, 5)).toEqual(
      metas.slice(0, 5).map((meta) => meta.name),
    );
  },
);
