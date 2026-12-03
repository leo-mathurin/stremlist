import { z } from "zod";
import {
  plexListRef,
  type ConnectionSource,
} from "@stremlist/shared/providers";
import { SourceUnavailableError } from "../types";
import {
  MAX_PAGES,
  PAGE_SIZE,
  readPlexPages,
  metadataById,
  titleEntries,
} from "./read";
import type { Reader } from "./read";

const API = "https://community.plex.tv/api";
const pageFields = "pageInfo { endCursor hasNextPage }";
const pageInfo = z.object({
  endCursor: z.string().nullable(),
  hasNextPage: z.boolean(),
});
const node = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i) });
const list = z.object({ name: z.string(), slug: z.string() });

async function communityPage<T>(
  get: Reader,
  query: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T>,
) {
  const result = z
    .object({
      errors: z
        .array(
          z.object({
            message: z.string().optional(),
            extensions: z.object({ code: z.string().optional() }).optional(),
          }),
        )
        .optional(),
      data: z.unknown(),
    })
    .parse(await get(API, { json: { query, variables } }));
  if (result.errors?.length) {
    const code = result.errors[0].extensions?.code;
    throw new SourceUnavailableError(
      code === "FORBIDDEN"
        ? "private"
        : code === "NOT_FOUND" ||
            result.errors[0].message ===
              "Custom list not found or access denied"
          ? "not_found"
          : "unavailable",
      "Plex could not read this list",
    );
  }
  return schema.parse(result.data);
}

function nextCursor(info: z.infer<typeof pageInfo>) {
  if (info.hasNextPage && !info.endCursor)
    throw new SourceUnavailableError(
      "unavailable",
      "Plex omitted the next page cursor",
    );
  return info.hasNextPage ? info.endCursor : null;
}

export async function profileLists(get: Reader, username: string) {
  const schema = z.object({
    userV2: z.object({
      customLists: z.object({ nodes: z.array(list), pageInfo }),
    }),
  });
  const result = await readPlexPages({
    first: null as string | null,
    maxPages: MAX_PAGES,
    async page(after) {
      const { userV2 } = await communityPage(
        get,
        `query($u:ID!,$after:String){userV2(user:{username:$u}){... on User {customLists(first:${PAGE_SIZE},after:$after){nodes{name slug} ${pageFields}}}}}`,
        { u: username, after },
        schema,
      );
      return {
        items: userV2.customLists.nodes,
        next: nextCursor(userV2.customLists.pageInfo),
      };
    },
  });
  return result.items.map(
    (item) =>
      ({
        ref: plexListRef(username, item.slug),
        kind: "list",
        label: item.name,
        defaultDisplayMode: "split",
      }) satisfies ConnectionSource,
  );
}

export async function profileSource(
  get: Reader,
  user: string,
  section: string,
  maxPages = MAX_PAGES,
) {
  const [kind, slug] = section.split("/");
  let name: string | undefined;
  const custom = kind === "lists";
  const field =
    kind === "ratings"
      ? "ratingsV2"
      : kind === "watch-history"
        ? "watchHistory"
        : "watchlist";
  const wrapped = !custom && field !== "watchlist";
  const nodes = wrapped
    ? z.array(
        z
          .object({ metadataItem: node.nullable() })
          .transform((n) => n.metadataItem),
      )
    : z.array(node);
  const page = z.object({ nodes, pageInfo });
  const result = await readPlexPages({
    first: null as string | null,
    maxPages,
    async page(after) {
      const vars = { u: user, after };
      let data;
      if (custom) {
        const answer = await communityPage(
          get,
          `query($u:String!,$s:String!,$after:String){customListBySlug(username:$u,slug:$s){name metadataItems(first:${PAGE_SIZE},after:$after){nodes{id} ${pageFields}}}}`,
          { ...vars, s: slug },
          z.object({
            customListBySlug: z
              .object({ name: z.string(), metadataItems: page })
              .nullable(),
          }),
        );
        data = answer.customListBySlug?.metadataItems;
        name = answer.customListBySlug?.name;
      } else {
        const answer = await communityPage(
          get,
          `query($u:ID!,$after:String){userV2(user:{username:$u}){... on User {items:${field}(first:${PAGE_SIZE},after:$after){nodes{${wrapped ? "metadataItem{id}" : "id"}} ${pageFields}}}}}`,
          vars,
          z.object({ userV2: z.object({ items: page.nullish() }).nullish() }),
        );
        data = answer.userV2?.items;
      }
      if (!data)
        throw new SourceUnavailableError(
          "not_found",
          "This Plex list is private or no longer exists",
        );
      return {
        items: data.nodes.flatMap((n) => (n ? [n.id] : [])),
        next: nextCursor(data.pageInfo),
      };
    },
  });
  return {
    name,
    complete: result.complete,
    async entries() {
      const titles = await metadataById(get, result.items);
      const rows = result.items.flatMap((k) => titles.get(k) ?? []);
      return titleEntries(get, custom ? rows : rows.reverse());
    },
  };
}
