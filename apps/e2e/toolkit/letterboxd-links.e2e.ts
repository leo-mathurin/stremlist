import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { SOURCE_LINK_MAX_LENGTH } from "@stremlist/shared/constants";
import {
  baseRoutes,
  routeResolve,
  saveButton,
  SAVE_NEW,
} from "./config.fixture";

const PASTE = "Paste a link to a watchlist or list";

test("the link check explains a Letterboxd share link that no longer works", async ({
  app,
  screen,
  browser,
}) => {
  const link =
    "https://letterboxd.com/someone/list/top-10/share/2OS5xaC1fJOBBvGv/";
  await baseRoutes(browser);
  const inputs = await routeResolve(browser, () => ({
    ok: false,
    reason: "not_found",
    provider: "letterboxd",
  }));
  await app.open("/configure");
  await screen.getByLabel(PASTE).fill(link);
  await screen.getByRole("button", "Add", { exact: true }).tap();
  await expect(
    screen.getByText(
      "This Letterboxd share link no longer works. Its owner turned off sharing or deleted the list. Ask them for a new share link.",
    ),
  ).toBeVisible();
  expect(inputs).toEqual([{ input: link }]);
  await expect(screen.getByText("No lists yet")).toBeVisible();
  await expect(saveButton(screen, SAVE_NEW)).toBeDisabled();
});

test("the link check refuses a link that is too long, without a request", async ({
  app,
  screen,
  browser,
}) => {
  await baseRoutes(browser);
  const inputs = await routeResolve(browser, () => ({
    ok: false,
    reason: "unavailable",
    provider: "letterboxd",
  }));
  const start = "https://letterboxd.com/someone/list/";
  const end = "/share/2OS5xaC1fJOBBvGv/";
  const link = `${start}${"a".repeat(SOURCE_LINK_MAX_LENGTH + 1 - start.length - end.length)}${end}`;
  await app.open("/configure");
  await screen.getByLabel(PASTE).fill(link);
  await screen.getByRole("button", "Add", { exact: true }).tap();
  await expect(
    screen.getByText(
      `This link is too long. Paste a link of at most ${SOURCE_LINK_MAX_LENGTH} characters.`,
    ),
  ).toBeVisible();
  expect(inputs).toEqual([]);
});
