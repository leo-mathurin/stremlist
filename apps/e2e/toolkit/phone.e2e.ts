import { test, type Browser } from "@e2e-dev/web";
import { expect } from "e2e";
import type { AccountConfigInput } from "@stremlist/shared/stremio.types";
import {
  accountId,
  backend,
  baseRoutes,
  configuration,
  resolved,
  routeCreateAccount,
  routeResolve,
  saveButton,
  savedLists,
  SAVE_NEW,
  toJson,
} from "./config.fixture";

const LINK = "https://trakt.tv/users/someone/watchlist";
const ADDON_URL = `${backend}/${accountId}/manifest.json`;

async function expectNoSidewaysScroll(browser: Browser) {
  await expect
    .poll(() =>
      browser.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    )
    .toBeLessThanOrEqual(0);
}

async function routeSavedConfig(
  browser: Browser,
  created: AccountConfigInput[],
) {
  await browser.route(`${backend}/${accountId}/config`, async (route) => {
    await route.fulfill({
      json: toJson({
        ...configuration,
        lists: created[0] ? savedLists(created[0]) : [],
        syncStatus: {},
      }),
    });
  });
}

test("on a phone, Home adds a List that saves, installs and survives a reload", async ({
  app,
  browser,
  screen,
}) => {
  await baseRoutes(browser);
  const inputs = await routeResolve(browser, (input) =>
    input === LINK
      ? resolved("trakt", "users/someone/watchlist", "watchlist", {
          suggestedTitle: "someone's watchlist",
        })
      : { ok: false, reason: "unrecognized" },
  );
  const created = await routeCreateAccount(browser);
  await routeSavedConfig(browser, created);
  await browser.setViewport({ width: 390, height: 844 });

  await app.open("/");
  const field = screen.getByLabel("Paste a link to a watchlist or list");
  await expect(field).toBeVisible();
  await expectNoSidewaysScroll(browser);
  await field.fill(LINK);
  await screen.getByRole("button", "Add this list").tap();
  await expect(browser).toHaveURL("/configure");

  const settings = screen.getByRole("button", /^Settings for /);
  await expect(settings).toHaveCount(1);
  await expectNoSidewaysScroll(browser);
  await saveButton(screen, SAVE_NEW).tap();
  await expect(browser).toHaveURL(`/configure?account=${accountId}`);
  expect(inputs.map((entry) => entry.input)).toEqual([LINK]);
  expect(created).toHaveLength(1);
  expect(created[0].lists).toMatchObject([
    {
      provider: "trakt",
      sourceRef: "users/someone/watchlist",
      catalogTitle: "someone's watchlist",
      position: 0,
    },
  ]);

  await expect(screen.getByLabel("Addon URL", { exact: true })).toHaveValue(
    ADDON_URL,
  );
  await expect(screen.getByRole("link", "Open Stremio Web")).toHaveAttribute(
    "href",
    `https://web.stremio.com/#/addons?addon=${encodeURIComponent(ADDON_URL)}`,
  );
  await expect(screen.getByRole("button", "Copy Addon URL")).toBeVisible();
  await expectNoSidewaysScroll(browser);

  await browser.reload();
  await expect(browser).toHaveURL(`/configure?account=${accountId}`);
  await expect(
    screen.getByRole("button", "Settings for someone's watchlist"),
  ).toBeVisible();
  await expect(screen.getByLabel("Addon URL", { exact: true })).toHaveValue(
    ADDON_URL,
  );
  await expectNoSidewaysScroll(browser);
  expect(created).toHaveLength(1);
});

test("on a phone, the page edges follow the dark panel without a restyle of the whole page", async ({
  app,
  browser,
  screen,
}) => {
  await baseRoutes(browser);
  await browser.setViewport({ width: 390, height: 844 });
  await app.open("/");
  await expect(
    screen.getByLabel("Paste a link to a watchlist or list"),
  ).toBeVisible();

  const edges = () =>
    browser.evaluate(() => {
      const color = (element: Element | null) =>
        element && getComputedStyle(element).backgroundColor;
      return {
        top: [
          color(document.documentElement),
          color(document.querySelector(".edge-top")),
        ],
        bottom: [
          color(document.body),
          color(document.querySelector(".edge-bottom")),
        ],
        theme:
          document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
            ?.content ?? null,
        inherited:
          document.documentElement.style.getPropertyValue(
            "--edge-top-background",
          ) +
          document.documentElement.style.getPropertyValue(
            "--edge-bottom-background",
          ),
      };
    });
  const ink = "rgb(20, 20, 20)";
  const paper = "rgb(240, 240, 240)";

  await expect
    .poll(edges)
    .toMatchObject({ top: [ink, ink], theme: "#141414", inherited: "" });
  await browser.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return null;
  });
  await expect.poll(edges).toEqual({
    top: [paper, paper],
    bottom: [paper, paper],
    theme: "#f0f0f0",
    inherited: "",
  });
  await browser.evaluate(() => {
    window.scrollTo(0, 0);
    return null;
  });
  await expect
    .poll(edges)
    .toMatchObject({ top: [ink, ink], theme: "#141414", inherited: "" });
});
