import { test, type Page } from "../integration-browser.js";
import { expect } from "../integration-expect.js";
import { configureUrl, saveConfigure } from "../helpers/configure.js";
import { getConnectionRow, resetDb, seedAccount } from "../helpers/db.js";
import {
  type FixtureBackend,
  startFixtureBackend,
} from "../helpers/fixture-backend.js";
import { present } from "../helpers/json.js";
import { routeToLoopback } from "../helpers/loopback-page.js";
import { routePageTo } from "../helpers/page-backend.js";

let backend: FixtureBackend;
const oldNote = /Plex grants account-wide access|Disconnect to revoke access/;

test.beforeAll(async () => {
  backend = await startFixtureBackend("./provider.fixture.ts");
});
test.beforeEach(async () => {
  await resetDb();
  backend.clearRequests();
});
test.afterAll(async () => {
  await backend?.stop();
});

async function openPlexSetup(page: Page) {
  const account = await seedAccount();
  await routePageTo(page, backend.url);
  await routeToLoopback(page, "https://app.plex.tv/auth**", {
    contentType: "text/html",
    body: `<!doctype html><a>Allow Stremlist</a><script>
      document.querySelector("a").href = new URLSearchParams(location.hash.slice(2)).get("forwardUrl");
    </script>`,
  });
  await page.goto(configureUrl(account));
  return account;
}

async function approvePin(page: Page, account: string) {
  const allow = page.getByRole("link", { name: "Allow Stremlist" });
  await expect(allow).toBeVisible();
  expect(new URL(page.url()).origin).toBe("https://app.plex.tv");
  const params = new URLSearchParams(new URL(page.url()).hash.slice(2));
  expect(params.get("code")).toBe("fixture-pin");
  await allow.click();
  await expect(page).toHaveURL(configureUrl(account));
  await expect(
    page.getByRole("button", { name: "Connected to Plex. Disconnect" }),
  ).toBeVisible();
}

test(
  "Connect Plex, add the Watchlist, read both Stremio Catalogs and disconnect",
  { tags: ["local"] },
  async ({ page }) => {
    const account = await openPlexSetup(page);
    const provider = page.getByRole("listitem").filter({ hasText: "Plex" });
    const connect = provider.getByRole("button", {
      name: "Connect",
      exact: true,
    });
    await expect(connect).toBeVisible();
    await expect(provider.getByText(oldNote)).toHaveCount(0);
    await connect.click();
    await approvePin(page, account);
    const picker = page.getByTestId("quick-add-plex");
    if ((await picker.getAttribute("aria-expanded")) !== "true")
      await picker.click();
    await page.getByRole("button", { name: "Watchlist", exact: true }).click();
    await saveConfigure(page);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Settings for Plex Watchlist" }),
    ).toBeVisible();

    const { lists } = (await backend.api.getConfig(account)).body;
    expect(lists).toMatchObject([
      { provider: "plex", sourceRef: "me/watchlist", displayMode: "split" },
    ]);
    const listId = lists[0].id;
    expect(
      await backend.api.listCatalogNames(account, listId, "movie"),
    ).toEqual(["The Shawshank Redemption"]);
    expect(
      await backend.api.listCatalogNames(account, listId, "series"),
    ).toEqual(["Breaking Bad"]);

    await page
      .getByRole("button", { name: "Connected to Plex. Disconnect" })
      .click();
    await page
      .getByRole("group", { name: "Disconnect Plex?" })
      .getByRole("button", { name: "Disconnect", exact: true })
      .click();
    await expect(connect).toBeVisible();
    expect(await getConnectionRow(account, "plex")).toBeNull();
    expect(
      backend
        .requests((url) => url.pathname === "/api/v2/users/signout")
        .map((r) => r.method),
    ).toEqual(["DELETE"]);
    expect(
      await backend.api.listCatalogNames(account, listId, "movie"),
    ).toEqual(["⚠️ This watchlist needs your Plex account"]);
  },
);

test(
  "A pasted Plex custom list survives the connection round trip and saves as a Catalog",
  { tags: ["local"] },
  async ({ page }) => {
    const account = await openPlexSetup(page);
    const url = "https://watch.plex.tv/u/friend/lists/Ab12-weekend-series";
    const input = page.getByLabel("Paste a link to a watchlist or list");
    const add = page.getByRole("button", { name: "Add", exact: true });
    await input.fill(url);
    await add.click();
    const connect = page.getByRole("button", {
      name: "Connect Plex",
      exact: true,
    });
    await expect(connect).toBeVisible();
    await expect(page.getByText(oldNote)).toHaveCount(0);
    await connect.click();
    await approvePin(page, account);
    const settings = page.getByRole("button", {
      name: "Settings for Weekend series",
    });
    await expect(settings).toBeVisible();
    await saveConfigure(page);
    await page.reload();
    await expect(settings).toBeVisible();
    const { lists } = (await backend.api.getConfig(account)).body;
    expect(lists).toMatchObject([
      {
        provider: "plex",
        sourceRef: "users/friend/lists/Ab12",
        catalogTitle: "Weekend series",
      },
    ]);
    expect(
      await backend.api.listCatalogNames(account, lists[0].id, "series"),
    ).toEqual(["Breaking Bad"]);
  },
);

test(
  "Quick add discovers and saves a shared Plex server library, collection and playlist",
  { tags: ["local"] },
  async ({ page }) => {
    const account = await openPlexSetup(page);
    await page
      .getByRole("listitem")
      .filter({ hasText: "Plex" })
      .getByRole("button", { name: "Connect", exact: true })
      .click();
    await approvePin(page, account);
    const picker = page.getByTestId("quick-add-plex");
    if ((await picker.getAttribute("aria-expanded")) !== "true")
      await picker.click();
    const sources = [
      [
        "Cinema · Movies",
        "library/1",
        "movie",
        ["Spirited Away", "The Shawshank Redemption"],
      ],
      [
        "Cinema · Drama (collection)",
        "collection/2",
        "movie",
        ["The Shawshank Redemption"],
      ],
      ["Cinema · Weekend (playlist)", "playlist/3", "series", ["Breaking Bad"]],
    ] as const;
    for (const [label] of sources) {
      await page.getByRole("button", { name: label, exact: true }).click();
    }
    await saveConfigure(page);
    await page.reload();
    const { lists } = (await backend.api.getConfig(account)).body;
    expect(lists).toHaveLength(sources.length);
    for (const [label, ref, type, titles] of sources) {
      await expect(
        page.getByRole("button", { name: "Settings for " + label }),
      ).toBeVisible();
      const list = present(
        lists.find(
          (row) =>
            row.provider === "plex" &&
            row.sourceRef === "servers/fixture-server/" + ref,
        ),
        label,
      );
      expect(
        (await backend.api.listCatalogNames(account, list.id, type)).sort(),
      ).toEqual(titles);
    }
  },
);
