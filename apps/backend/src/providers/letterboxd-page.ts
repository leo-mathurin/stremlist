import type { Element } from "domhandler";
import { z } from "zod";
import { attribute, closest, parseHtml, select, text } from "../lib/html";

export const letterboxdFilmPathSegment = z
  .string()
  .regex(/^(?:[a-z0-9]+(?:[-_][a-z0-9]+)*|film:\d+)$/);

const posterIdentifier = z.object({ uid: z.string() });
const letterboxdFilmSchema = z
  .object({
    uid: z.string().regex(/^film:\d+$/),
    slug: letterboxdFilmPathSegment,
    title: z.string().min(1),
    year: z.number().int().min(1870).max(2200).optional(),
    watchedAt: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .refine(({ slug, uid }) => !slug.startsWith("film:") || slug === uid);
export type LetterboxdFilm = z.infer<typeof letterboxdFilmSchema>;
export const letterboxdSnapshotSchema = z.object({
  films: z.array(letterboxdFilmSchema).max(4000),
  complete: z.boolean(),
  title: z.string(),
  /** The number of pages that the pagination shows, when it shows one. */
  pages: z.number().int().positive().optional(),
});

function diaryDate(card: Element) {
  const row = closest("tr.diary-entry-row", card);
  if (!row) return undefined;
  for (const node of select("a[href*='/for/']", row)) {
    const match = /\/for\/(\d{4})\/(\d{2})\/(\d{2})\/?$/.exec(
      attribute(node, "href") ?? "",
    );
    if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  }
  return undefined;
}

/**
 * Whether a 403 body is Letterboxd's own Forbidden page, which it sends for a
 * private watchlist. A refusal of Stremlist comes from Cloudflare instead,
 * with its own page. The markers are in the first 2 KB.
 */
export function isLetterboxdForbiddenPage(html: string) {
  return (
    /<title>\s*Letterboxd - Forbidden\s*<\/title>/i.test(html) ||
    /analytic_params\['template'\]\s*=\s*'\/errors\/forbidden'/.test(html)
  );
}

/**
 * Parse one Letterboxd collection page. `diary` reads diary rows and their
 * watch dates.
 */
export function parseLetterboxdPage(html: string, { diary = false } = {}) {
  const document = parseHtml(html);
  const find = (selector: string) => select(selector, document);
  const isClosed = (node: Element | undefined) =>
    Boolean(node?.sourceCodeLocation?.endTag);
  const closed = (selector: string) => find(selector).some(isClosed);
  const completeDocument =
    isClosed(find("html")[0]) && isClosed(find("body")[0]);
  const title = text(find("title")).trim();
  const blocked =
    (!/Letterboxd/i.test(title) &&
      /^(Just a moment|Attention Required|Access Denied)/i.test(title)) ||
    find("form#challenge-form, .cf-error-details").length > 0 ||
    /Access is temporarily restricted/i.test(
      text(find("main, #challenge-stage")),
    );
  const films: LetterboxdFilm[] = [];
  const invalid: string[] = [];
  for (const card of find("[data-postered-identifier]")) {
    let identifier: unknown;
    try {
      identifier = JSON.parse(
        attribute(card, "data-postered-identifier") ?? "null",
      );
    } catch {
      invalid.push("poster");
      continue;
    }
    const uid = posterIdentifier.safeParse(identifier);
    if (!uid.success || !uid.data.uid.startsWith("film:")) {
      invalid.push("identifier");
      continue;
    }
    const name = attribute(card, "data-item-name") ?? "";
    const match = /^(.*?)\s*\((\d{4})\)$/.exec(name);
    const parsed = letterboxdFilmSchema.safeParse({
      uid: uid.data.uid,
      slug: attribute(card, "data-item-slug"),
      title: match?.[1] ?? name,
      year: match ? Number(match[2]) : undefined,
      watchedAt: diary ? diaryDate(card) : undefined,
    });
    if (!parsed.success) {
      invalid.push("poster");
      continue;
    }
    films.push(parsed.data);
  }
  const emptyGrid = find("ul.poster-list.-grid").some(
    (node) =>
      isClosed(node) && select("*", node).length === 0 && !text(node).trim(),
  );
  const empty = diary
    ? films.length === 0 &&
      closed("table#diary-table") &&
      find("tr.diary-entry-row").length === 0
    : films.length === 0 && (emptyGrid || closed("main section.empty-text"));
  const nextLink = find("a.next, a[rel='next']")[0];
  const next = nextLink ? (attribute(nextLink, "href") ?? null) : null;
  if (nextLink && !next?.trim()) invalid.push("pagination");
  const pages = Math.max(
    0,
    ...find(".paginate-pages a[href]").map((node) =>
      Number(/\/page\/(\d+)\/?$/.exec(attribute(node, "href") ?? "")?.[1] ?? 0),
    ),
  );
  return {
    films,
    next,
    pages: pages > 0 ? pages : null,
    blocked,
    valid:
      !blocked &&
      invalid.length === 0 &&
      completeDocument &&
      /Letterboxd/i.test(title) &&
      (films.length > 0 || empty),
    title:
      text(find("h1").slice(0, 1)).trim() || title.replace(/\s*[•|].*$/, ""),
  };
}
