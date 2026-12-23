import { http, passthrough } from "msw";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { useMswServer } from "../../test/helpers/msw.test-utils";
import { wikidataImdbIds } from "../wikidata";

const server = useMswServer();

beforeEach(() => {
  server.use(
    http.post(/^https:\/\/[a-z-]+\.wikidata\.org\/sparql$/, () =>
      passthrough(),
    ),
  );
});

describe("wikidataImdbIds, live", () => {
  it.each([
    ["Letterboxd", "P6127", "inception", "tt1375666"],
    ["SensCritique", "P10100", "473747", "tt1663662"],
  ])(
    "maps a %s ID in a request of more than 200 IDs",
    async (_source, property, id, imdbId) => {
      const missing = Array.from(
        { length: 200 },
        (_, index) => `stremlist-missing-${index}`,
      );
      const found = await wikidataImdbIds(property, [...missing, id]);
      expect([...found]).toEqual([[id, imdbId]]);
    },
  );
});
