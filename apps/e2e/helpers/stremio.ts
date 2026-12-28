import type { CatalogType } from "@stremlist/shared/constants";
import { routeAddonRequests, type Page } from "../integration-browser.js";
import { expect } from "../integration-expect.js";
import { BACKEND_URL, STREMIO_WEB_URL } from "../env.js";

export function addonsDeepLink(manifestUrl: string) {
  return `${STREMIO_WEB_URL}/#/addons?addon=${encodeURIComponent(manifestUrl)}`;
}

export function discoverUrl(
  manifestUrl: string,
  type: CatalogType,
  catalogId: string,
) {
  return `${STREMIO_WEB_URL}/#/discover/${encodeURIComponent(manifestUrl)}/${type}/${encodeURIComponent(catalogId)}`;
}

/**
 * A button of the addon dialog that the deep link opens. The Board has an
 * "Install" link too, in its prompt for the desktop app, so look only in the
 * dialog.
 */
export function addonDialogButton(page: Page, name: "Install" | "Uninstall") {
  return page
    .locator('[class*="modal-dialog-container"]')
    .getByText(name, { exact: true });
}

/**
 * Open the addon deep link and complete the install through the modal.
 * Resolves once the modal is gone and the addon shows as installed.
 */
export async function installAddon(page: Page, manifestUrl: string) {
  const origin = new URL(manifestUrl).origin;
  if (origin !== BACKEND_URL) await routeAddonRequests(page.context(), origin);
  await page.goto(addonsDeepLink(manifestUrl));
  const installButton = addonDialogButton(page, "Install");
  await expect(installButton).toBeVisible();
  await installButton.click();
  await expect(
    page.getByText("Stremlist", { exact: true }).first(),
  ).toBeVisible();
}

/**
 * Uninstall the addon from the Addons page, confirming in the modal.
 * Stremio adds a Configure button when the manifest arrives, which moves
 * Uninstall: a click at its old position opens the configure page instead.
 * So send the click to the button itself. Resolves once Stremio no longer
 * lists the addon.
 */
export async function uninstallAddon(page: Page, manifestUrl: string) {
  await page.goto(addonsDeepLink(manifestUrl));
  const uninstallButton = addonDialogButton(page, "Uninstall");
  await expect(uninstallButton).toBeVisible();
  await uninstallButton.dispatchEvent("click");
  await expect(page.getByText("Stremlist", { exact: true })).toHaveCount(0);
}

/**
 * Titles of the meta items currently rendered on a Discover page, in order.
 * Stremio Web keeps the Board mounted behind Discover, with its own links.
 */
export async function discoverItemTitles(page: Page) {
  const links = page.locator('a[href^="#/detail/"][title]:visible');
  await expect(links.first()).toBeVisible();
  return links.evaluateAll((elements) =>
    elements.map((el) => el.getAttribute("title") ?? ""),
  );
}
