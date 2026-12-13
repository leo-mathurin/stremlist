import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "../integration-expect.js";
import { test } from "../integration-browser.js";
import type {
  ConfigListInput,
  NewTitlesSummary,
  StremioMeta,
} from "@stremlist/shared/stremio.types";
import {
  asInput,
  getCatalog,
  getManifest,
  getMeta,
  isRefreshResult,
  ok,
} from "../helpers/api.js";
import { CATALOG_TITLES, seedCatalog } from "../helpers/catalog.fixture.js";
import {
  configureUrl,
  SAVED_REINSTALL,
  saveConfigure,
} from "../helpers/configure.js";
import {
  clearRefreshCooldown,
  getConnectionRow,
  getSourceListEntries,
  getSourceListSyncs,
  resetDb,
  seedAccount,
  seedAccountWithLists,
  seedConnection,
  seedDetectionHistory,
  seedList,
} from "../helpers/db.js";
import type { FixtureBackend } from "../helpers/fixture-backend.js";
import { startFixtureBackend } from "../helpers/fixture-backend.js";
import { isRecord, parsed, present } from "../helpers/json.js";
import { seedCachedCatalog } from "../helpers/r2.js";
import type { SourceFixture } from "../helpers/source-transport.js";
import { CATALOG_FIXTURE_USER } from "../helpers/test-data.js";

const WATCHLIST = "ur9999999999201";
const TRAKT_USER = "e2e-fixture";
const TRAKT_REF = `users/${TRAKT_USER}/watchlist`;
const A = "tt9910001";
const B = "tt9910002";
const C = "tt9910003";
const D = "tt9910004";
const E = "tt9910005";
const TITLES: SourceFixture["titles"] = {
  [A]: { name: "QA Detection Alpha", year: 2001, type: "movie" },
  [B]: { name: "QA Detection Bravo", year: 2002, type: "movie" },
  [C]: { name: "QA Detection Charlie", year: 2003, type: "movie" },
  [D]: { name: "QA Detection Delta", year: 2004, type: "movie" },
  [E]: { name: "QA Detection Echo", year: 2005, type: "series" },
};
const NEVER_RESOLVED = { trakt: 99_009, name: "QA Never On IMDb", year: 2020 };

const DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function sources(
  imdb: string[],
  trakt: SourceFixture["trakt"][string]["items"] = [],
  read: { imdbFails?: boolean; imdbCapped?: boolean } = {},
  watchlist = WATCHLIST,
) {
  return {
    imdb: {
      [watchlist]: { ids: imdb, fail: read.imdbFails, capped: read.imdbCapped },
    },
    trakt: { [TRAKT_USER]: { items: trakt } },
    titles: TITLES,
  };
}

function traktItem(trakt: number, imdb: string) {
  return { trakt, imdb, name: TITLES[imdb].name, year: TITLES[imdb].year };
}

const cachedTitle = (imdbId: string) => ({
  ...CATALOG_TITLES[0],
  id: imdbId,
  name: TITLES[imdbId].name,
});

let backend: FixtureBackend;
let fixtureDir: string;
let fixtureFile: string;

function writeSources(state: SourceFixture) {
  writeFileSync(fixtureFile, JSON.stringify(state));
}

test.beforeAll(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "stremlist-sources-"));
  fixtureFile = join(fixtureDir, "sources.json");
  writeSources(sources([]));
  backend = await startFixtureBackend("./source-transport.ts", {
    E2E_SOURCE_FIXTURE_FILE: fixtureFile,
  });
});
test.afterAll(async () => {
  await backend?.stop();
  rmSync(fixtureDir, { recursive: true, force: true });
});
test.beforeEach(resetDb);

function seedDetectionAccount(
  lists: {
    provider: "imdb" | "trakt";
    sourceRef: string;
    title: string;
    displayMode?: "movie" | "split";
  }[],
) {
  return seedAccountWithLists(
    lists.map((list) => ({
      provider: list.provider,
      sourceRef: list.sourceRef,
      catalogTitle: list.title,
      displayMode: list.displayMode ?? "movie",
    })),
    { newTitlesCatalog: true },
  );
}

async function refreshAll(accountId: string, state: SourceFixture) {
  writeSources(state);
  await clearRefreshCooldown(accountId);
  return parsed(
    ok(await backend.api.refresh(accountId)),
    isRefreshResult,
    "refresh answer",
  );
}

async function newTitles(
  accountId: string,
  type: "movie" | "series" = "movie",
  extra: { search?: string; skip?: number } = {},
) {
  const { status, metas } = await backend.api.getCatalog(
    accountId,
    type,
    `new-titles-${type}`,
    extra,
  );
  expect(status).toBe(200);
  return metas;
}

const ids = (metas: StremioMeta[]) => metas.map((meta) => meta.id);

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();

async function saveLists(accountId: string, lists: ConfigListInput[]) {
  return parsed(
    ok(await backend.api.postConfig(accountId, lists)),
    isSaveAnswer,
    "save answer",
  );
}

function isSaveAnswer(
  value: unknown,
): value is { newTitles: NewTitlesSummary | null } {
  return (
    isRecord(value) && (value.newTitles === null || isRecord(value.newTitles))
  );
}

const detected = (list: string) =>
  new RegExp(
    `^Detected by Stremlist on ${DATE.format(new Date())} in ${list}.`,
  );

const EMPTY_SUMMARY = { detected: 0, latestDetectedAt: null, waitingLists: 0 };

test(
  "the first refresh is the Baseline; later additions show once, newest first",
  { tags: ["local"] },
  async () => {
    const { accountId } = await seedDetectionAccount([
      { provider: "imdb", sourceRef: WATCHLIST, title: "QA watchlist" },
      { provider: "trakt", sourceRef: TRAKT_REF, title: "QA Trakt picks" },
    ]);

    const baseline = await refreshAll(
      accountId,
      sources([A, B], [traktItem(1, A)]),
    );
    expect(baseline).toMatchObject({ refreshed: 2, failed: 0 });
    expect(baseline.newTitles).toEqual(EMPTY_SUMMARY);
    expect(await newTitles(accountId)).toEqual([]);

    await refreshAll(accountId, sources([A, B, C], [traktItem(1, A)]));
    expect(ids(await newTitles(accountId))).toEqual([C]);

    const last = await refreshAll(
      accountId,
      sources([A, B, C], [traktItem(1, A), traktItem(3, C), traktItem(4, D)]),
    );
    const metas = await newTitles(accountId);
    expect(metas.map((meta) => [meta.id, meta.name])).toEqual([
      [D, "QA Detection Delta"],
      [C, "QA Detection Charlie"],
    ]);
    expect(metas[0].description).toMatch(detected("QA Trakt picks"));
    expect(metas[1].description).toMatch(detected("QA watchlist"));
    expect(last.newTitles).toMatchObject({ detected: 2, waitingLists: 0 });

    const manifest = await backend.api.getManifest(accountId);
    expect(manifest.catalogs[0]).toMatchObject({
      id: "new-titles-movie",
      name: "Stremlist New titles",
      type: "movie",
    });
    expect(manifest.catalogs.map((catalog) => catalog.id)).not.toContain(
      "new-titles-series",
    );
  },
);

test(
  "a failed refresh between two complete ones creates no removal and no new title",
  { tags: ["local"] },
  async () => {
    const { accountId } = await seedDetectionAccount([
      { provider: "imdb", sourceRef: WATCHLIST, title: "QA watchlist" },
    ]);
    await refreshAll(accountId, sources([A, B]));
    await refreshAll(accountId, sources([A, B, C]));
    expect(ids(await newTitles(accountId))).toEqual([C]);
    const before = await getSourceListEntries(accountId);

    const failed = await refreshAll(
      accountId,
      sources([], [], { imdbFails: true }),
    );
    expect(failed).toMatchObject({ refreshed: 0, failed: 1 });
    expect(await getSourceListEntries(accountId)).toEqual(before);
    expect(ids(await newTitles(accountId))).toEqual([C]);

    await refreshAll(accountId, sources([A, B, C]));
    expect(await getSourceListEntries(accountId)).toEqual(before);
    expect(before.every((row) => row.removed_at === null)).toBe(true);
    expect(ids(await newTitles(accountId))).toEqual([C]);
  },
);

test(
  "an Unresolved entry does not block the Baseline or the detection of others",
  { tags: ["local"] },
  async () => {
    const { accountId } = await seedDetectionAccount([
      { provider: "trakt", sourceRef: TRAKT_REF, title: "QA Trakt picks" },
    ]);

    const baseline = await refreshAll(
      accountId,
      sources([], [traktItem(1, A), NEVER_RESOLVED]),
    );
    expect(baseline).toMatchObject({ refreshed: 1, failed: 0 });
    expect(baseline.newTitles?.waitingLists).toBe(0);

    await refreshAll(
      accountId,
      sources([], [traktItem(1, A), NEVER_RESOLVED, traktItem(2, B)]),
    );
    const metas = await newTitles(accountId);
    expect(ids(metas)).toEqual([B]);
    expect(metas[0].description).toMatch(detected("QA Trakt picks"));
    expect(
      (await getSourceListEntries(accountId)).map((row) => [
        row.entry_key,
        row.imdb_id,
        row.detected_at === null,
        row.removed_at,
      ]),
    ).toEqual([
      ["trakt-movie:1", A, true, null],
      ["trakt-movie:2", B, false, null],
      ["trakt-movie:99009", null, true, null],
    ]);
  },
);

test(
  "a read cut short by the page cap is served but never compared",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId } = await seedDetectionAccount([
      { provider: "imdb", sourceRef: WATCHLIST, title: "QA watchlist" },
    ]);

    const capped = await refreshAll(
      accountId,
      sources([A, B], [], { imdbCapped: true }),
    );
    expect(capped).toMatchObject({ refreshed: 1, failed: 0 });
    expect(capped.newTitles).toEqual({ ...EMPTY_SUMMARY, waitingLists: 1 });
    expect(await getSourceListSyncs(accountId)).toEqual([]);
    const manifest = await backend.api.getManifest(accountId);
    const listCatalog = manifest.catalogs.find(
      (catalog) => !catalog.id.startsWith("new-titles-"),
    );
    const served = await backend.api.getCatalog(
      accountId,
      "movie",
      present(listCatalog, "the catalog of the List").id,
    );
    expect(ids(served.metas).sort()).toEqual([A, B]);

    await page.goto(configureUrl(accountId));
    await expect(
      page.getByTestId("new-titles-row").getByText("Nothing detected yet"),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Settings for Stremlist New titles" })
      .click();
    await expect(
      page.getByText(
        /Stremlist could not read 1 list in full yet, so it cannot compare it/,
      ),
    ).toBeVisible();

    const baseline = await refreshAll(accountId, sources([A, B, C]));
    expect(baseline.newTitles).toEqual(EMPTY_SUMMARY);
    expect(await newTitles(accountId)).toEqual([]);
    const known = await getSourceListEntries(accountId);
    expect(
      known.map((row) => [row.entry_key, row.detected_at, row.removed_at]),
    ).toEqual([
      [`imdb:${A}`, null, null],
      [`imdb:${B}`, null, null],
      [`imdb:${C}`, null, null],
    ]);

    await refreshAll(accountId, sources([A], [], { imdbCapped: true }));
    expect(await getSourceListEntries(accountId)).toEqual(known);

    await refreshAll(accountId, sources([A, B, C, D]));
    expect(ids(await newTitles(accountId))).toEqual([D]);
    await page.reload();
    await expect(
      page.getByText(/^1 title detected, the latest /),
    ).toBeVisible();
  },
);

test(
  "a Title that leaves and comes back keeps its first detection, also when its List is removed and added again",
  { tags: ["local"] },
  async () => {
    const { accountId } = await seedDetectionAccount([
      { provider: "imdb", sourceRef: WATCHLIST, title: "QA watchlist" },
      { provider: "trakt", sourceRef: TRAKT_REF, title: "QA Trakt picks" },
    ]);
    const trakt = [traktItem(1, A)];
    const entryOf = async (imdbId: string) =>
      (await getSourceListEntries(accountId)).find(
        (row) => row.entry_key === `imdb:${imdbId}`,
      );

    await refreshAll(accountId, sources([A, B], trakt));
    await refreshAll(accountId, sources([A, B, C], trakt));
    const first = await entryOf(C);
    expect(first?.detected_at).toBeTruthy();
    const firstDetectedAt = present(first?.detected_at, "the detection of C");
    const detectedC = {
      ...EMPTY_SUMMARY,
      detected: 1,
      latestDetectedAt: new Date(firstDetectedAt).toISOString(),
    };

    const gone = await refreshAll(accountId, sources([A, B], trakt));
    expect(gone.newTitles).toEqual(EMPTY_SUMMARY);
    expect(await newTitles(accountId)).toEqual([]);
    expect((await entryOf(C))?.removed_at).toBeTruthy();

    const back = await refreshAll(accountId, sources([A, B, C], trakt));
    expect(back.newTitles).toEqual(detectedC);
    expect(ids(await newTitles(accountId))).toEqual([C]);
    expect(await entryOf(C)).toMatchObject({
      detected_at: firstDetectedAt,
      removed_at: null,
    });

    const [watchlistList, traktList] = ok(
      await backend.api.getConfig(accountId),
    ).lists;
    const history = await getSourceListSyncs(accountId);
    const removed = await saveLists(accountId, asInput([traktList]));
    expect(removed.newTitles).toEqual(EMPTY_SUMMARY);
    expect(await newTitles(accountId)).toEqual([]);
    expect(await getSourceListSyncs(accountId)).toEqual(history);

    const [readded] = asInput([watchlistList]);
    const added = await saveLists(accountId, [
      ...asInput([traktList]),
      { ...readded, id: undefined },
    ]);
    expect(added.newTitles).toEqual(detectedC);
    await refreshAll(accountId, sources([A, B, C], trakt));
    expect(await getSourceListSyncs(accountId)).toEqual(history);
    const metas = await newTitles(accountId);
    expect(ids(metas)).toEqual([C]);
    expect(metas[0].description).toMatch(detected("QA watchlist"));
    const { status, meta } = await getMeta(accountId, "movie", C);
    expect(status).toBe(200);
    expect(meta).toMatchObject({ id: C, name: "QA Detection Charlie" });
  },
);

test(
  "series have their own New titles catalog, without search and paged with skip",
  { tags: ["local"] },
  async () => {
    const { accountId } = await seedDetectionAccount([
      {
        provider: "imdb",
        sourceRef: WATCHLIST,
        title: "QA watchlist",
        displayMode: "split",
      },
    ]);
    await refreshAll(accountId, sources([A]));
    await refreshAll(accountId, sources([A, E, C]));

    const manifest = await backend.api.getManifest(accountId);
    const catalogOf = (type: string) => ({
      id: `new-titles-${type}`,
      name: "Stremlist New titles",
      type,
      extra: [{ name: "skip", isRequired: false }],
    });
    expect(manifest.catalogs.slice(0, 2)).toEqual(
      ["movie", "series"].map(catalogOf),
    );
    expect(ids(await newTitles(accountId, "movie"))).toEqual([C]);
    expect(ids(await newTitles(accountId, "series"))).toEqual([E]);
    expect(await newTitles(accountId, "movie", { search: "Charlie" })).toEqual(
      [],
    );
    expect(await newTitles(accountId, "movie", { skip: 100 })).toEqual([]);
  },
);

test(
  "the private copy of a Legacy alias install keeps the setting and starts its own Baseline",
  { tags: ["local"] },
  async () => {
    const alias = "ur9999999999203";
    const legacyId = await seedAccount({
      legacyImdbUserId: alias,
      newTitlesCatalog: true,
    });
    const listId = await seedList(legacyId, {
      provider: "imdb",
      sourceRef: alias,
      catalogTitle: "QA alias",
      displayMode: "movie",
      position: 0,
    });
    const at = new Date().toISOString();
    await seedCachedCatalog(listId, [cachedTitle(A)]);
    await seedDetectionHistory(
      legacyId,
      { provider: "imdb", sourceRef: alias },
      { baselineAt: at, lastSyncAt: at },
      [{ imdbId: A, detectedAt: at }],
    );
    expect(ids(await newTitles(alias))).toEqual([A]);

    writeSources(sources([A, B], [], {}, alias));
    const upgraded = await backend.api.upgrade(alias);
    expect(upgraded.status).toBe(200);
    const accountId = present(upgraded.body.accountId, "the copy's Account ID");
    await expect.poll(() => getSourceListSyncs(accountId)).toHaveLength(1);

    expect(ok(await backend.api.getConfig(accountId)).newTitles).toEqual({
      enabled: true,
      settings: {
        catalogTitle: "Stremlist New titles",
        sortOption: "detected_at-desc",
        displayMode: "movie",
        position: 0,
        catalogSettings: {},
      },
      summary: EMPTY_SUMMARY,
    });
    const manifest = await backend.api.getManifest(accountId);
    expect(manifest.catalogs[0]).toMatchObject({ id: "new-titles-movie" });
    expect(await newTitles(accountId)).toEqual([]);

    await refreshAll(accountId, sources([A, B, C], [], {}, alias));
    expect(ids(await newTitles(accountId))).toEqual([C]);
    expect(await getSourceListSyncs(legacyId)).toHaveLength(1);
    expect(ids(await newTitles(alias))).toEqual([A]);
  },
);

test(
  "a disconnect forgets only the history that the Connection could read",
  { tags: ["local"] },
  async () => {
    const { accountId, listIds } = await seedDetectionAccount([
      { provider: "imdb", sourceRef: WATCHLIST, title: "QA watchlist" },
      { provider: "trakt", sourceRef: "me/history", title: "QA history" },
    ]);
    await seedConnection(accountId, "trakt", { username: TRAKT_USER });
    const connection = await getConnectionRow(accountId, "trakt");
    if (!connection) throw new Error("Missing seeded Connection");
    const identity = {
      accountId,
      provider: "trakt" as const,
      authorization: connection.authorization_version,
    };
    const history = [
      {
        listId: listIds[0],
        source: { provider: "imdb" as const, sourceRef: WATCHLIST },
        imdbId: A,
        at: daysAgo(2),
      },
      {
        listId: listIds[1],
        source: { provider: "trakt" as const, sourceRef: "me/history" },
        imdbId: B,
        at: daysAgo(1),
        connectionUser: TRAKT_USER,
      },
    ];
    for (const entry of history) {
      await seedCachedCatalog(
        entry.listId,
        [cachedTitle(entry.imdbId)],
        entry.source.provider === "trakt" ? identity : undefined,
      );
      await seedDetectionHistory(
        accountId,
        entry.source,
        {
          baselineAt: daysAgo(5),
          lastSyncAt: entry.at,
          connectionUser: entry.connectionUser,
        },
        [{ imdbId: entry.imdbId, detectedAt: entry.at }],
      );
    }
    expect(ids(await newTitles(accountId))).toEqual([B, A]);

    const disconnected = await backend.api.disconnect(accountId, "trakt");
    expect(disconnected.status).toBe(200);
    expect(
      (await getSourceListSyncs(accountId)).map((row) => [
        row.provider,
        row.source_ref,
      ]),
    ).toEqual([["imdb", WATCHLIST]]);
    expect(ids(await newTitles(accountId))).toEqual([A]);
    expect(
      ok(await backend.api.getConfig(accountId)).newTitles.summary,
    ).toEqual({
      detected: 1,
      latestDetectedAt: history[0].at,
      waitingLists: 1,
    });
  },
);

test(
  "Legacy alias requests never show Lists that need a Connection",
  { tags: ["local"] },
  async () => {
    const alias = "ur9999999999202";
    const accountId = await seedAccount({
      legacyImdbUserId: alias,
      newTitlesCatalog: true,
    });
    const at = new Date().toISOString();
    const lists = [
      { provider: "imdb" as const, sourceRef: alias, id: A },
      { provider: "trakt" as const, sourceRef: "me/history", id: B },
    ];
    for (const [position, list] of lists.entries()) {
      const listId = await seedList(accountId, {
        provider: list.provider,
        sourceRef: list.sourceRef,
        catalogTitle: list.provider,
        displayMode: "movie",
        position,
      });
      await seedCachedCatalog(listId, [cachedTitle(list.id)]);
      await seedDetectionHistory(
        accountId,
        list,
        { baselineAt: at, lastSyncAt: at },
        [{ imdbId: list.id, detectedAt: at }],
      );
    }

    const { status, metas } = await getCatalog(
      alias,
      "movie",
      "new-titles-movie",
    );
    expect(status).toBe(200);
    expect(ids(metas)).toEqual([A]);
  },
);

test(
  "a merged List detects in each Source list, shows a Title once and waits for each Baseline",
  { tags: ["local"] },
  async ({ page }) => {
    const accountId = await seedAccount({ newTitlesCatalog: true });
    const listId = await seedList(accountId, {
      provider: "imdb",
      sourceRef: WATCHLIST,
      catalogTitle: "QA merged",
      displayMode: "movie",
      sortOption: "added_at-asc",
      position: 0,
      mergedSources: [{ provider: "trakt", sourceRef: TRAKT_REF }],
    });

    const first = await refreshAll(
      accountId,
      sources([], [traktItem(1, A)], { imdbFails: true }),
    );
    expect(first.newTitles).toEqual({ ...EMPTY_SUMMARY, waitingLists: 1 });
    expect(await getSourceListSyncs(accountId)).toMatchObject([
      { provider: "trakt", source_ref: TRAKT_REF },
    ]);

    await refreshAll(accountId, sources([A, B], [traktItem(1, A)]));
    expect(await newTitles(accountId)).toEqual([]);

    await refreshAll(accountId, sources([A, B, C], [traktItem(1, A)]));
    const last = await refreshAll(
      accountId,
      sources([A, B, C], [traktItem(1, A), traktItem(3, C), traktItem(4, D)]),
    );
    const metas = await newTitles(accountId);
    expect(ids(metas)).toEqual([D, C]);
    for (const meta of metas) {
      expect(meta.description).toMatch(detected("QA merged"));
    }
    expect(last.newTitles).toMatchObject({ detected: 2, waitingLists: 0 });
    const imdbC = (await getSourceListEntries(accountId)).filter(
      (row) => row.imdb_id === C,
    );
    expect(imdbC).toHaveLength(2);

    const before = (await getSourceListEntries(accountId)).filter(
      (row) => row.provider === "imdb",
    );
    await refreshAll(
      accountId,
      sources([], [traktItem(3, C), traktItem(4, D)], { imdbFails: true }),
    );
    const after = await getSourceListEntries(accountId);
    expect(after.filter((row) => row.provider === "imdb")).toEqual(before);
    expect(
      after.find((row) => row.provider === "trakt" && row.imdb_id === A)
        ?.removed_at,
    ).not.toBeNull();
    expect(ids(await newTitles(accountId))).toEqual([D, C]);

    const served = await backend.api.getCatalog(
      accountId,
      "movie",
      `wl-${listId}-movie`,
    );
    expect(ids(served.metas).sort()).toEqual([A, B, C, D]);
    await page.goto(configureUrl(accountId));
    await expect(
      page.getByText(/^2 titles detected, the latest /),
    ).toBeVisible();
  },
);

test(
  "the built-in list previews and saves its release order, filters, and position",
  { tags: ["local"] },
  async ({ page }) => {
    const { accountId, catalogId } = await seedCatalog();
    const [first, second, third, fourth, fromRemovedList] = CATALOG_TITLES;
    const detectedAt = daysAgo(3);
    await seedDetectionHistory(
      accountId,
      { provider: "imdb", sourceRef: CATALOG_FIXTURE_USER },
      { baselineAt: daysAgo(5), lastSyncAt: daysAgo(2) },
      [
        { imdbId: first.id },
        { imdbId: second.id, detectedAt },
        { imdbId: third.id, detectedAt },
        { imdbId: fourth.id, detectedAt },
      ],
    );
    const removeId = await seedList(accountId, {
      provider: "imdb",
      sourceRef: WATCHLIST,
      position: 1,
      catalogTitle: "Other films",
    });
    await seedCachedCatalog(removeId, [fromRemovedList]);
    await seedDetectionHistory(
      accountId,
      { provider: "imdb", sourceRef: WATCHLIST },
      { baselineAt: daysAgo(5), lastSyncAt: daysAgo(2) },
      [{ imdbId: fromRemovedList.id, detectedAt }],
    );

    await page.goto(configureUrl(accountId));
    const add = page.getByRole("button", { name: "Add New titles" });
    const row = page.getByTestId("new-titles-row");
    const titleLinks = row.getByRole("link", { name: /on IMDb/ });
    const previewOrder = () =>
      titleLinks.evaluateAll((links) =>
        links.map((link) => link.getAttribute("href")),
      );
    const orderedTitles = (titles: StremioMeta[]) =>
      titles.map(({ id }) => `https://www.imdb.com/title/${id}/`);
    await expect(row).toHaveCount(0);
    await add.click();
    await expect(
      row.getByText("4 titles detected, the latest 3 days ago"),
    ).toBeVisible();
    await expect
      .poll(previewOrder)
      .toEqual(orderedTitles([second, third, fourth, fromRemovedList]));
    await page.getByRole("button", { name: "Remove Other films" }).click();
    await expect
      .poll(previewOrder)
      .toEqual(orderedTitles([second, third, fourth]));
    await row.getByLabel("Sort order").click();
    await page
      .getByRole("option", { name: "Release Date (Newest First)" })
      .click();
    await expect
      .poll(previewOrder)
      .toEqual(orderedTitles([fourth, second, third]));

    await row
      .getByRole("button", { name: "Settings for Stremlist New titles" })
      .click();
    await row.getByLabel("Catalog title").fill("Recent releases");
    await row.getByLabel("Show", { exact: true }).click();
    await page.getByRole("option", { name: "Movies only" }).click();
    await row
      .getByRole("button", { name: "Move down, Recent releases" })
      .click();
    await row.getByRole("button", { name: "Filters & extra catalogs" }).click();
    await row.getByLabel("Minimum IMDb rating").click();
    await page.getByRole("option", { name: "8 and above" }).click();
    await expect.poll(previewOrder).toEqual(orderedTitles([fourth, third]));
    await row.getByRole("checkbox", { name: "90 min or less" }).check();
    await row.getByRole("checkbox", { name: "Discover only" }).check();

    await saveConfigure(page, { message: SAVED_REINSTALL });
    await page.reload();
    await expect(add).toHaveCount(0);
    await expect(
      row.getByText("Recent releases", { exact: true }),
    ).toBeVisible();
    await expect(row.getByLabel("Sort order")).toHaveText(
      "Release Date (Newest First)",
    );

    const manifest = await getManifest(accountId);
    expect(manifest.catalogs.map(({ id }) => id)).toEqual([
      catalogId,
      "new-titles-movie",
      "new-titles-movie--short",
    ]);
    expect(manifest.catalogs[1].name).toBe("Recent releases");
    await expect(
      row.getByTitle("Shows only in Stremio Discover"),
    ).toBeVisible();
    for (const catalog of manifest.catalogs.slice(1)) {
      expect(catalog.extra?.find((extra) => extra.name === "genre")).toEqual({
        name: "genre",
        isRequired: true,
        options: ["All"],
        optionsLimit: 1,
      });
    }
    const catalog = await getCatalog(accountId, "movie", "new-titles-movie");
    expect(ids(catalog.metas)).toEqual([fourth.id, third.id]);
    expect(catalog.metas[0].description).toMatch(
      /^Detected by Stremlist on \d{1,2} \w{3} \d{4} in Release QA\./,
    );
    expect(
      ids(
        (await getCatalog(accountId, "movie", "new-titles-movie--short")).metas,
      ),
    ).toEqual([fourth.id]);

    await page.getByRole("button", { name: "I'll reinstall myself" }).click();
    await page.getByRole("button", { name: "I did it" }).click();
    await expect(page.getByRole("button", { name: "I did it" })).toHaveCount(0);

    await row.getByRole("button", { name: "Remove Recent releases" }).click();
    await expect(add).toBeVisible();
    await expect(
      page.getByText("These changes need a reinstall.", { exact: true }),
    ).toBeVisible();
    await saveConfigure(page, { message: SAVED_REINSTALL });
    expect(
      (await getManifest(accountId)).catalogs.map((catalog) => catalog.id),
    ).not.toContain("new-titles-movie");
    expect(await getCatalog(accountId, "movie", "new-titles-movie")).toEqual({
      status: 200,
      metas: [],
    });
  },
);
