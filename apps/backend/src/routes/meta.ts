import { Hono } from "hono";
import type { AccountContext } from "../services/account-context";
import {
  getAccountContext,
  isPublicContext,
} from "../services/account-context";
import { findMetaInAccountCache } from "../services/lists";

const CONTEXT_HOLD_SECONDS = 15;
const MAX_STALE_SECONDS = 360;
const CDN_FRESH_SECONDS = 60;
const CDN_STALE_SECONDS =
  MAX_STALE_SECONDS - CDN_FRESH_SECONDS - CONTEXT_HOLD_SECONDS;
const CDN_CACHE = `public, s-maxage=${CDN_FRESH_SECONDS}, stale-while-revalidate=${CDN_STALE_SECONDS}`;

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

  const accountKey = c.req.param("accountKey");
  let held = false;
  let context = await getAccountContext(accountKey, {
    maxAgeMs: CONTEXT_HOLD_SECONDS * 1_000,
    onHeld: () => {
      held = true;
    },
  }).catch(() => null);
  if (!context) return c.json({ meta: null });
  if (context.access.account.metadataLanguage === "stremio") {
    if (!held) c.header("Vercel-CDN-Cache-Control", CDN_CACHE);
    return c.json({ meta: null });
  }
  let failed = false;
  const find = (from: AccountContext) =>
    findMetaInAccountCache(from.access, type, id, from, () => {
      failed = true;
    });
  let item = await find(context);
  if (held && !item && !isPublicContext(context)) {
    const current = await getAccountContext(accountKey, {
      revalidate: true,
    }).catch(() => null);
    if (!current) return c.json({ meta: null });
    if (current !== context) {
      context = current;
      item = await find(context);
    }
  }
  const notFoundInHeldContext = held && !item;
  if (
    !failed &&
    !notFoundInHeldContext &&
    isPublicContext(context) &&
    !context.access.account.rpdbApiKey
  ) {
    c.header("Vercel-CDN-Cache-Control", CDN_CACHE);
  }
  return c.json({ meta: item });
});

export default meta;
