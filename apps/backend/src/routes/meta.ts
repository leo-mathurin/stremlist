import { Hono } from "hono";
import { getAccountContext } from "../services/account-context";
import { findMetaInAccountCache } from "../services/lists";

const meta = new Hono();

meta.get("/:accountKey/meta/:type/:id.json", async (c) => {
  const type = c.req.param("type");

  if (type === "series") return c.json({ meta: null });

  const id = (c.req.param("id") ?? c.req.param("id.json")).replace(
    /\.json$/u,
    "",
  );

  const context = await getAccountContext(c.req.param("accountKey")).catch(
    () => null,
  );
  if (!context) return c.json({ meta: null });
  const item = await findMetaInAccountCache(context.access, type, id, context);
  return c.json({ meta: item });
});

export default meta;
