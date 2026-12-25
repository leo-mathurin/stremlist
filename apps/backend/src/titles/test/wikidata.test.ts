import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { letterboxdProvider } from "../../providers/letterboxd";
import { senscritiqueProvider } from "../../providers/senscritique";
import type { ProviderAdapter, SourceEntry } from "../../providers/types";
import { onFakeClock } from "../../test/helpers/clock.test-utils";
import { db, resetRpc } from "../../test/helpers/mock-supabase";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import {
  FakeWikidata,
  WIKIDATA_SPARQL,
} from "../../test/helpers/wikidata.test-utils";
import { resolveEntries } from "../resolver";
import { wikidataImdbIds } from "../wikidata";

const server = useMswServer();
const wikidata = new FakeWikidata();

const tt = (n: number) => `tt${String(n).padStart(7, "0")}`;

function withOnlyWikidata(provider: ProviderAdapter) {
  return {
    ...provider,
    resolverStrategies: provider.resolverStrategies?.filter(({ name }) =>
      name.includes("wikidata"),
    ),
  } satisfies ProviderAdapter;
}

beforeEach(() => {
  db.reset();
  resetRpc();
  wikidata.reset();
  server.use(wikidata.handler);
  vi.spyOn(console, "error");
  return () => {
    vi.useRealTimers();
  };
});

describe.each([
  {
    source: "Letterboxd",
    property: "P6127",
    adapter: withOnlyWikidata(letterboxdProvider),
    entry: (id: number) =>
      ({
        externalIds: { letterboxd: { uid: `film:${id}`, slug: `film-${id}` } },
      }) satisfies SourceEntry,
    externalId: (id: number) => `film-${id}`,
  },
  {
    source: "SensCritique",
    property: "P10100",
    adapter: withOnlyWikidata(senscritiqueProvider),
    entry: (id: number) =>
      ({ externalIds: { senscritique: id } }) satisfies SourceEntry,
    externalId: String,
  },
])(
  "$source IDs on Wikidata ($property)",
  ({ property, adapter, entry, externalId }) => {
    it("merges the answers of batches of at most 200 IDs", async () => {
      const ids = Array.from({ length: 401 }, (_, index) => externalId(index));
      ids.forEach((id, index) => wikidata.link(property, id, tt(index + 1)));

      const found = await onFakeClock(() =>
        wikidataImdbIds(property, [...ids, ids[0]]),
      );

      expect(wikidata.queries.map(({ values }) => values.length)).toEqual([
        200, 200, 1,
      ]);
      expect(wikidata.queries.every((q) => q.property === property)).toBe(true);
      expect([...found]).toEqual(ids.map((id, index) => [id, tt(index + 1)]));
    });

    it("leaves out ambiguous and missing IDs, and keeps repeated links to one Title", async () => {
      wikidata.link(property, externalId(1), tt(1), tt(2));
      wikidata.link(property, externalId(2), tt(3), tt(3));

      const found = await onFakeClock(() =>
        wikidataImdbIds(property, [1, 2, 3].map(externalId)),
      );

      expect([...found]).toEqual([[externalId(2), tt(3)]]);
    });

    it("fails the whole lookup when a later batch fails", async () => {
      const ids = Array.from({ length: 201 }, (_, index) => externalId(index));
      let calls = 0;
      server.use(
        http.post(WIKIDATA_SPARQL, ({ request }) => {
          calls += 1;
          return calls === 1
            ? wikidata.answer(request)
            : HttpResponse.json(
                { errorType: "backend_timeout" },
                { status: 504 },
              );
        }),
      );

      await expect(
        onFakeClock(() => wikidataImdbIds(property, ids)),
      ).rejects.toThrow("HTTP 504");
      expect(calls).toBe(2);
    });

    it("retries after an outage, without caching the entry as missing", async () => {
      wikidata.link(property, externalId(1), tt(1));
      wikidata.failStatus = 503;

      const during = await onFakeClock(() =>
        resolveEntries(adapter, [entry(1)]),
      );
      expect(during).toMatchObject({ resolved: [], deferred: 1 });
      expect(db.getTable("title_id_map")).toEqual([]);

      wikidata.failStatus = null;
      const after = await onFakeClock(() =>
        resolveEntries(adapter, [entry(1)]),
      );
      expect(after.deferred).toBe(0);
      expect(after.resolved.map(({ imdbId }) => imdbId)).toEqual([tt(1)]);
      expect(db.getTable("title_id_map")).toMatchObject([{ imdb_id: tt(1) }]);
    });
  },
);

describe("Wikidata requests", () => {
  it("sends the query as a form POST and asks for SPARQL JSON", async () => {
    const sent: Request[] = [];
    server.use(
      http.post(WIKIDATA_SPARQL, ({ request }) => {
        sent.push(request.clone());
        return wikidata.answer(request);
      }),
    );

    await onFakeClock(() => wikidataImdbIds("P6127", ["inception"]));

    expect(sent).toHaveLength(1);
    expect(sent[0].headers.get("Content-Type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(sent[0].headers.get("Accept")).toBe(
      "application/sparql-results+json",
    );
    expect(sent[0].headers.get("User-Agent")).toMatch(/^Stremlist\//);
  });

  it("retries once after a 429 without a Retry-After header", async () => {
    wikidata.link("P10100", "473747", tt(1));
    let calls = 0;
    server.use(
      http.post(WIKIDATA_SPARQL, ({ request }) => {
        calls += 1;
        return calls === 1
          ? new HttpResponse(null, { status: 429 })
          : wikidata.answer(request);
      }),
    );

    const found = await onFakeClock(() =>
      wikidataImdbIds("P10100", ["473747"]),
    );

    expect([...found]).toEqual([["473747", tt(1)]]);
    expect(calls).toBe(2);
  });
});
