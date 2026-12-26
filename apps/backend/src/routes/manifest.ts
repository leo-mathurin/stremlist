import {
  ACCOUNT_KEY_PATTERN,
  BASE_MANIFEST,
  IMDB_USER_ID_PATTERN,
} from "@stremlist/shared/constants";
import { Hono } from "hono";
import { getAccountContext } from "../services/account-context";
import { ensureLegacyAccount } from "../services/accounts";
import { buildAccountManifest } from "../services/addon-manifest";
import { refreshImdbListsEarly } from "../services/imdb-early-refresh";

const manifest = new Hono();

function configurationRequired() {
  return {
    ...structuredClone(BASE_MANIFEST),
    behaviorHints: { configurable: true, configurationRequired: true },
  };
}

manifest.get("/manifest.json", (c) => c.json(configurationRequired()));

manifest.get("/:accountKey/manifest.json", async (c) => {
  const key = c.req.param("accountKey");
  if (!ACCOUNT_KEY_PATTERN.test(key)) {
    return c.json(configurationRequired(), 404);
  }

  try {
    let context = await getAccountContext(key, { revalidate: true });
    if (!context && IMDB_USER_ID_PATTERN.test(key)) {
      await ensureLegacyAccount(key);
      context = await getAccountContext(key, { revalidate: true });
    }
    if (!context) return c.json(configurationRequired());

    const built = await buildAccountManifest(context.access, key, context);
    refreshImdbListsEarly(context);
    return c.json(built);
  } catch (error) {
    console.error(
      `Error serving manifest for ${key}:`,
      error instanceof Error ? error.message : error,
    );
    return c.json(configurationRequired());
  }
});

export default manifest;
