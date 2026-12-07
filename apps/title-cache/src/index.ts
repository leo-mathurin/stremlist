import { verifyBearerToken } from "./auth";
import { getPosters, getTranslations, putPosters, putTranslations } from "./db";
import { pruneExpired } from "./prune";
import {
  parsePostersGet,
  parsePostersPut,
  parseTranslationsGet,
  parseTranslationsPut,
} from "./validation";

export interface Env {
  DB: D1Database;
  TITLE_CACHE_TOKEN?: string;
}

const KNOWN_PATHS = new Set([
  "/translations/get",
  "/translations/put",
  "/posters/get",
  "/posters/put",
]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function readJsonBody(request: Request) {
  try {
    const value: unknown = await request.json();
    return { ok: true as const, value };
  } catch {
    return { ok: false as const, error: "invalid JSON body" };
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname } = new URL(request.url);
    if (!KNOWN_PATHS.has(pathname)) {
      return json({ error: "not found" }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: "method not allowed" }, 405);
    }

    const authStatus = await verifyBearerToken(
      request.headers.get("Authorization"),
      env.TITLE_CACHE_TOKEN,
    );
    if (authStatus === "unconfigured") {
      return json({ error: "service unavailable" }, 503);
    }
    if (authStatus === "unauthorized") {
      return json({ error: "unauthorized" }, 401);
    }

    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) {
      return json({ error: parsedBody.error }, 400);
    }

    switch (pathname) {
      case "/translations/get": {
        const parsed = parseTranslationsGet(parsedBody.value);
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const { rows } = await getTranslations(
          env.DB,
          parsed.value.language,
          parsed.value.ids,
        );
        return json({ rows });
      }
      case "/translations/put": {
        const parsed = parseTranslationsPut(parsedBody.value);
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const { rowsWritten } = await putTranslations(
          env.DB,
          parsed.value.language,
          parsed.value.rows,
        );
        return json({ rows_written: rowsWritten });
      }
      case "/posters/get": {
        const parsed = parsePostersGet(parsedBody.value);
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const { rows } = await getPosters(
          env.DB,
          parsed.value.source,
          parsed.value.ids,
        );
        return json({ rows });
      }
      case "/posters/put": {
        const parsed = parsePostersPut(parsedBody.value);
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const { rowsWritten } = await putPosters(
          env.DB,
          parsed.value.source,
          parsed.value.rows,
        );
        return json({ rows_written: rowsWritten });
      }
      default:
        return json({ error: "not found" }, 404);
    }
  },

  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      pruneExpired(env.DB).then((summary) => {
        console.log(
          `Pruned ${summary.translationsDeleted} translations and ${summary.postersDeleted} posters (${summary.rowsRead} rows read, ${summary.rowsWritten} rows written)`,
        );
      }),
    );
  },
} satisfies ExportedHandler<Env>;
