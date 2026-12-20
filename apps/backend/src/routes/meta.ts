import { Hono } from "hono";
import {
  getAccountContext,
  isPublicContext,
} from "../services/account-context";
import { findMetaInAccountCache } from "../services/lists";

const meta = new Hono();

meta.get("/:accountKey/meta/:type/:id.json", async (c) => {
  c.header("Cache-Control", "no-store");
  const type = c.req.param("type");

  if (type === "series") {
    c.header("Vercel-CDN-Cache-Control", "public, s-maxage=3600");
    return c.json({ meta: null });
  }

  const id = (c.req.param("id") ?? c.req.param("id.json")).replace(
    /\.json$/u,
    "",
  );

  const context = await getAccountContext(c.req.param("accountKey")).catch(
    () => null,
  );
  if (!context) return c.json({ meta: null });
  if (context.access.account.metadataLanguage === "stremio") {
    c.header(
      "Vercel-CDN-Cache-Control",
      "public, s-maxage=60, stale-while-revalidate=300",
    );
    return c.json({ meta: null });
  }
  let failed = false;
  const item = await findMetaInAccountCache(
    context.access,
    type,
    id,
    context,
    () => {
      failed = true;
    },
  );
  if (
    !failed &&
    isPublicContext(context) &&
    !context.access.account.rpdbApiKey
  ) {
    c.header(
      "Vercel-CDN-Cache-Control",
      "public, s-maxage=60, stale-while-revalidate=300",
    );
  }
  return c.json({ meta: item });
});

export default meta;
