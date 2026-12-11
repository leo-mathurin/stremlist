import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MergeableList } from "@stremlist/shared/list-merge";
import type { ConnectionSummary } from "@stremlist/shared/stremio.types";
import {
  connectProviderOf,
  missingConnections,
  previewConnectionKey,
  keptCatalogSettings,
  traktCutsList,
} from "../connections.ts";

const trakt: ConnectionSummary = {
  provider: "trakt",
  username: "a",
  connectedAt: "2026-10-01T00:00:00.000Z",
  needsRenewalSince: null,
};

const merged: MergeableList = {
  provider: "imdb",
  sourceRef: "ur1000001",
  mergedSources: [{ provider: "simkl", sourceRef: "me/plantowatch" }],
};

describe("missingConnections", () => {
  test("names the Providers that the List needs and the Account lacks", () => {
    assert.deepEqual(missingConnections(merged, [trakt]), ["simkl"]);
    assert.deepEqual(
      missingConnections(merged, [
        trakt,
        { ...trakt, provider: "simkl", username: null },
      ]),
      [],
    );
  });
});

describe("traktCutsList", () => {
  const watchlist: MergeableList = {
    provider: "trakt",
    sourceRef: "users/sean/watchlist",
  };
  const synced = (titleCount: number) =>
    ({ kind: "synced", at: "2026-12-11T00:00:00.000Z", titleCount }) as const;

  test("names a public Trakt profile list that refreshed without a Connection", () => {
    assert.equal(traktCutsList(watchlist, [], synced(25)), true);
    assert.equal(
      traktCutsList(
        { ...merged, mergedSources: [{ ...watchlist }] },
        [],
        synced(80),
      ),
      true,
    );
    assert.equal(
      traktCutsList(
        watchlist,
        [{ ...trakt, needsRenewalSince: "2026-12-10T00:00:00.000Z" }],
        synced(25),
      ),
      true,
    );
  });

  test("stays silent with a working Connection, a small list, or a list Trakt does not cut", () => {
    assert.equal(traktCutsList(watchlist, [trakt], synced(25)), false);
    assert.equal(traktCutsList(watchlist, [], synced(12)), false);
    assert.equal(
      traktCutsList(watchlist, [], { kind: "waiting", reconnected: false }),
      false,
    );
    assert.equal(
      traktCutsList(
        { provider: "trakt", sourceRef: "users/sean/lists/top" },
        [],
        synced(25),
      ),
      false,
    );
    assert.equal(
      traktCutsList(
        { provider: "trakt", sourceRef: "trending" },
        [],
        synced(50),
      ),
      false,
    );
  });
});

describe("connectProviderOf", () => {
  test("follows the Source list of a Connection problem", () => {
    assert.equal(
      connectProviderOf(
        merged,
        {
          kind: "connection",
          renew: true,
          stillShown: false,
          source: { provider: "trakt", sourceRef: "me/watchlist" },
          othersShown: true,
        },
        ["simkl"],
      ),
      "trakt",
    );
  });

  test("else asks for the first missing Connection, else the List's Provider", () => {
    assert.equal(connectProviderOf(merged, null, ["simkl"]), "simkl");
    assert.equal(connectProviderOf(merged, null, []), "imdb");
  });
});

describe("previewConnectionKey", () => {
  const list: MergeableList = {
    provider: "trakt",
    sourceRef: "me/watchlist",
    mergedSources: [{ provider: "imdb", sourceRef: "ls1000002" }],
  };

  test("is empty without a Connection to a Provider of the List", () => {
    assert.equal(previewConnectionKey(list, []), "");
    assert.equal(
      previewConnectionKey(list, [{ ...trakt, provider: "simkl" }]),
      "",
    );
  });

  test("changes when the Connection needs renewal or comes back", () => {
    const connected = previewConnectionKey(list, [trakt]);
    const refused = previewConnectionKey(list, [
      { ...trakt, needsRenewalSince: "2026-10-02T00:00:00.000Z" },
    ]);
    const again = previewConnectionKey(list, [
      { ...trakt, connectedAt: "2026-10-03T00:00:00.000Z" },
    ]);
    assert.notEqual(connected, "");
    assert.notEqual(refused, connected);
    assert.notEqual(again, connected);
  });
});

test("filters kept before several genres read their genre as a Show genres choice", () => {
  const legacy = { genre: "Drama", decade: 1990 };
  assert.deepEqual(keptCatalogSettings(legacy), {
    decade: 1990,
    genres: ["Drama"],
  });
  const both = { genre: "Drama", genres: ["Comedy"] };
  assert.deepEqual(keptCatalogSettings(both), { genres: ["Comedy"] });
  const current = { genres: ["Drama"] };
  assert.equal(keptCatalogSettings(current), current);
});
