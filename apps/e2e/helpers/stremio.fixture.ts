import { readFileSync, writeFileSync } from "node:fs";
import type { FixtureRequest } from "./fetch.fixture.js";
import { unsupported } from "./fetch.fixture.js";
import { isFakeStremio } from "./fake-stremio.js";
import { parseJson } from "./json.js";

const json = (body: unknown, status = 200) => Response.json(body, { status });

function stremioFile() {
  const file = process.env.E2E_WATCH_STREMIO;
  if (!file) throw new Error("E2E_WATCH_STREMIO is not set");
  return file;
}

function stremio({ request, url, body }: FixtureRequest) {
  if (request.method !== "POST") {
    unsupported(request, "Stremio API calls are POST requests");
  }
  const state = parseJson(
    readFileSync(stremioFile(), "utf8"),
    isFakeStremio,
    "fake Stremio",
  );
  const call = (body ?? {}) as {
    authKey?: string;
    ids?: string[];
    addons?: Record<string, unknown>[];
  };
  if (call.authKey !== state.authKey) {
    unsupported(request, "Stremio request without the fixture session");
  }
  const mtime = (item: Record<string, unknown>) =>
    Date.parse(String(item._mtime));
  switch (url.pathname) {
    case "/api/getUser":
      return json({
        result: {
          email: "member@example.com",
          trakt: state.trakt ? { access_token: "stremio-trakt" } : null,
        },
      });
    case "/api/datastoreMeta":
      if (state.unavailable) return json({ error: "Fixture outage" }, 503);
      return json({ result: state.library.map((i) => [i._id, mtime(i)]) });
    case "/api/datastoreGet":
      return json({
        result: state.library.filter((item) =>
          (call.ids ?? []).includes(String(item._id)),
        ),
      });
    case "/api/addonCollectionGet":
      return json({ result: { addons: state.addons } });
    case "/api/addonCollectionSet":
      writeFileSync(
        stremioFile(),
        JSON.stringify({ ...state, addons: call.addons ?? [] }),
      );
      return json({ result: { success: true } });
    default:
      unsupported(request, "Unexpected Stremio request");
  }
}

function cinemeta({ request, url }: FixtureRequest) {
  if (
    request.method !== "GET" ||
    !/^\/meta\/(?:movie|series)\/tt\d+\.json$/u.test(url.pathname)
  ) {
    unsupported(request, "Unexpected Cinemeta request");
  }
  if (url.pathname !== "/meta/series/tt0903747.json") {
    return json({ meta: null });
  }
  return json({
    meta: {
      id: "tt0903747",
      videos: [349232, 349233, 349235].map((tvdb, index) => ({
        id: `tt0903747:1:${index + 1}`,
        season: 1,
        episode: index + 1,
        released: `2008-01-${String(20 + index).padStart(2, "0")}T00:00:00.000Z`,
        tvdb_id: tvdb,
      })),
    },
  });
}

export const stremioHosts = {
  "api.strem.io": stremio,
  "v3-cinemeta.strem.io": cinemeta,
};
