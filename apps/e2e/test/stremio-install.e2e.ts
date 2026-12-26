import { expect } from "../integration-expect.js";
import { test } from "../integration-browser.js";
import { addonManifestUrl } from "../env.js";
import { bootstrapLegacy } from "../helpers/api.js";
import { configureUrl } from "../helpers/configure.js";
import { resetDb, seedImdbAccount } from "../helpers/db.js";
import {
  addonDialogButton,
  addonsDeepLink,
  installAddon,
} from "../helpers/stremio.js";
import { PUBLIC_USER } from "../helpers/test-data.js";

test.beforeEach(resetDb);

test(
  "installs and uninstalls the addon through Stremio Web",
  { tags: ["live-smoke"] },
  async ({ page }) => {
    const manifestUrl = addonManifestUrl((await seedImdbAccount()).accountId);

    await installAddon(page, manifestUrl);

    await page.goto(addonsDeepLink(manifestUrl));
    await page.reload();
    const uninstall = addonDialogButton(page, "Uninstall");
    await expect(uninstall).toBeVisible();
    await uninstall.click();

    await page.goto(addonsDeepLink(manifestUrl));
    await page.reload();
    await expect(addonDialogButton(page, "Install")).toBeVisible();
  },
);

test(
  "configure page links straight into Stremio Web's install dialog",
  { tags: ["live-regression"] },
  async ({ page, context }) => {
    const { accountId } = await seedImdbAccount();
    await page.goto(configureUrl(accountId));

    const popupPromise = context.waitForEvent("page");
    await page.getByRole("link", { name: "Open Stremio Web" }).click();
    const popup = await popupPromise;
    await popup.waitForLoadState();
    expect(popup.url()).toBe(addonsDeepLink(addonManifestUrl(accountId)));
    await expect(addonDialogButton(popup, "Install")).toBeVisible();
  },
);

test(
  "a Legacy alias Addon URL still installs in Stremio Web",
  { tags: ["live-regression"] },
  async ({ page }) => {
    await bootstrapLegacy(PUBLIC_USER);
    const manifestUrl = addonManifestUrl(PUBLIC_USER);
    await installAddon(page, manifestUrl);
    await page.goto(addonsDeepLink(manifestUrl));
    await page.reload();
    await expect(addonDialogButton(page, "Uninstall")).toBeVisible();
  },
);
