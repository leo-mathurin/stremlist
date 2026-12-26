import { zValidator } from "@hono/zod-validator";
import {
  ACCOUNT_KEY_PATTERN,
  SOURCE_LINK_MAX_LENGTH,
} from "@stremlist/shared/constants";
import { CATALOG_PRESETS } from "@stremlist/shared/catalog-settings";
import { METADATA_LANGUAGES } from "@stremlist/shared/metadata-language";
import { MAX_SOURCES_PER_ACCOUNT } from "@stremlist/shared/list-merge";
import { LOOKUP_POSTER_SOURCES } from "@stremlist/shared/poster";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod";
import { listBody } from "../../services/account-config";
import type { AccountAccess } from "../../services/accounts";
import { resolveAccountKey } from "../../services/accounts";
import { newTitlesSettingsSchema } from "../../services/catalog-settings";
import { canShowFirstTitles } from "../../services/first-titles";
import {
  previewCatalogTitles,
  previewDetectedCatalogTitles,
  previewDetectedList,
  previewList,
} from "../../services/list-preview";
import { resolveSourceLink } from "../../services/source-links";
import { accountKeyParam } from "./access";

const previewAccessFields = {
  accountKey: accountKeyParam.shape.accountKey.optional(),
  ticket: z.guid().optional(),
  posterLookup: z.enum(LOOKUP_POSTER_SOURCES).nullable().optional(),
};
const sourcePreviewBody = listBody
  .pick({
    provider: true,
    sourceRef: true,
    mergedSources: true,
    sortOption: true,
    displayMode: true,
    catalogSettings: true,
  })
  .extend({ ...previewAccessFields, kind: z.undefined().optional() });
const newTitlesPreviewBody = newTitlesSettingsSchema
  .pick({ sortOption: true, displayMode: true, catalogSettings: true })
  .extend({
    ...previewAccessFields,
    kind: z.literal("new-titles"),
    sources: z
      .array(listBody.pick({ provider: true, sourceRef: true }))
      .max(MAX_SOURCES_PER_ACCOUNT)
      .optional(),
  });

const previewBody = z.union([
  sourcePreviewBody.extend({
    metadataLanguage: z.enum(METADATA_LANGUAGES).optional(),
    firstTitles: z.boolean().optional(),
  }),
  newTitlesPreviewBody,
]);
const pageFields = {
  catalog: z.object({
    type: z.enum(["movie", "series", "mixed"]),
    preset: z.enum(CATALOG_PRESETS.map((preset) => preset.id)).nullable(),
  }),
  offset: z.number().int().min(0).max(100_000),
};
const previewTitlesBody = z.union([
  sourcePreviewBody.extend(pageFields),
  newTitlesPreviewBody.extend(pageFields),
]);

async function previewAccess(accountKey: string | undefined) {
  return accountKey ? resolveAccountKey(accountKey) : null;
}

function lastFetchedTimestamp(access: AccountAccess | null) {
  const value = access?.account.lastFetchedAt;
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

/** Source lists and Lists before they are saved. */
const lists = new Hono()
  .post(
    "/links/resolve",
    zValidator(
      "json",
      z.object({
        /** A longer link is refused in the answer ("too_long"), not here. */
        input: z
          .string()
          .trim()
          .min(1)
          .max(SOURCE_LINK_MAX_LENGTH * 4),
        accountKey: z.string().regex(ACCOUNT_KEY_PATTERN).optional(),
        /** The place in the Provider's queue from a queued answer. */
        ticket: z.guid().optional(),
      }),
    ),
    async (c) => {
      const { input, accountKey, ticket } = c.req.valid("json");
      const access = accountKey ? await resolveAccountKey(accountKey) : null;
      return c.json(await resolveSourceLink(input, access, ticket ?? null));
    },
  )

  .post("/lists/preview", zValidator("json", previewBody), async (c) => {
    const { accountKey, ticket, ...list } = c.req.valid("json");
    const access = await previewAccess(accountKey);
    if (list.kind === "new-titles") {
      return c.json(await previewDetectedList(list, access));
    }
    const { firstTitles, ...source } = list;
    const request = {
      ...source,
      connectionAccountId: access?.via === "private" ? access.account.id : null,
      accountId: access?.account.id ?? null,
      ticket: ticket ?? null,
      minFetchedAt: lastFetchedTimestamp(access),
    };
    if (!firstTitles || !canShowFirstTitles(request)) {
      return c.json(await previewList(request));
    }
    c.header("Content-Type", "application/x-ndjson");
    c.header("Cache-Control", "no-store");
    return stream(c, async (body) => {
      let finished = false;
      const preview = await previewList(request, (first) => {
        if (!finished) void body.writeln(JSON.stringify(first));
      });
      finished = true;
      await body.writeln(JSON.stringify(preview));
    });
  })

  .post(
    "/lists/preview/titles",
    zValidator("json", previewTitlesBody),
    async (c) => {
      const { accountKey, ticket, ...request } = c.req.valid("json");
      const access = await previewAccess(accountKey);
      if (request.kind === "new-titles") {
        return c.json(await previewDetectedCatalogTitles(request, access));
      }
      return c.json(
        await previewCatalogTitles({
          ...request,
          connectionAccountId:
            access?.via === "private" ? access.account.id : null,
          accountId: access?.account.id ?? null,
          ticket: ticket ?? null,
          minFetchedAt: lastFetchedTimestamp(access),
        }),
      );
    },
  );

export default lists;
