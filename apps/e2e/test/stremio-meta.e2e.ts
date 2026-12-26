import { expect } from "../integration-expect.js";
import { test } from "../integration-browser.js";
import { addonManifestUrl } from "../env.js";
import { getCatalog } from "../helpers/api.js";
import { resetDb, seedImdbAccount } from "../helpers/db.js";
import { discoverUrl, installAddon } from "../helpers/stremio.js";

test.beforeEach(resetDb);

test(
  "catalog items open their detail page",
  { tags: ["live-regression"] },
  async ({ page }) => {
    const { accountId, listId } = await seedImdbAccount();
    const catalogId = `wl-${listId}-movie`;
    const manifestUrl = addonManifestUrl(accountId);
    const { metas } = await getCatalog(accountId, "movie", catalogId);
    const first = metas[0];

    await installAddon(page, manifestUrl);
    await page.goto(discoverUrl(manifestUrl, "movie", catalogId));

    const firstItem = page.locator('a[href^="#/detail/"]:visible').first();
    await expect(firstItem).toBeVisible();
    await firstItem.click();

    await expect(page).toHaveURL(new RegExp(`#/detail/movie/${first.id}`));
    await expect(
      page.locator(`img[src*="${first.id}"]:visible`).first(),
    ).toBeVisible();
  },
);
