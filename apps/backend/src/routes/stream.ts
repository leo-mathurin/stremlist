import { Hono } from "hono";
import { scheduleBackgroundTask } from "../lib/background";
import { backendOrigin } from "../lib/urls";
import { getAccountContext } from "../services/account-context";
import { buildActionStreams, parseStreamId } from "../services/actions";
import { onStreamRequest } from "../services/watch/trigger";

const stream = new Hono();

stream.get("/:accountKey/stream/:type/:id.json", async (c) => {
  c.header("Cache-Control", "no-store");
  const empty = { streams: [], cacheMaxAge: 0 };
  const type = c.req.param("type");
  const id = (c.req.param("id") ?? c.req.param("id.json")).replace(
    /\.json$/u,
    "",
  );
  if (type !== "movie" && type !== "series") return c.json(empty);

  const target = parseStreamId(type, id);
  if (!target) return c.json(empty);

  try {
    const context = await getAccountContext(c.req.param("accountKey"), {
      revalidate: true,
    });
    if (context?.access.via !== "private") return c.json(empty);
    const accountId = context.access.account.id;
    if (context.tracked) {
      scheduleBackgroundTask(() => onStreamRequest(accountId, type, id));
    }
    const origin = backendOrigin(c);
    const streams = await buildActionStreams(
      context.access.account,
      target,
      (kind, op) =>
        `${origin}/${accountId}/actions/${kind}/${op}/${type}/${encodeURIComponent(id)}`,
      undefined,
      context.connections,
    );
    return c.json({ streams, cacheMaxAge: 0 });
  } catch (error) {
    console.error(
      "Failed to build action streams:",
      error instanceof Error ? error.message : error,
    );
    return c.json(empty);
  }
});

export default stream;
