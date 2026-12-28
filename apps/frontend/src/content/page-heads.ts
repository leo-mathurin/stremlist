import { SITE } from "./site";

/** What the document head says about a public page. */
export interface PageHead {
  seoTitle: string;
  description: string;
  summary: string;
}

/**
 * Kept apart from the Markdown registry: every page of the app reads these,
 * and the registry holds the full text of the changelog and the terms.
 */
export const PAGE_HEADS = {
  "/": {
    seoTitle: SITE.title,
    description: SITE.description,
    summary: `${SITE.description} Paste public list links or connect a Trakt, Simkl, MDBList, Bingers or Plex account to create catalogs in Stremio.`,
  },
  "/changelog": {
    seoTitle: `Changelog - ${SITE.name}`,
    description:
      "See what's new in Stremlist. A history of updates and improvements to the Stremio addon for your watchlists and lists.",
    summary:
      "A dated history of Stremlist releases, features, fixes and performance improvements.",
  },
  "/terms": {
    seoTitle: `Terms & Privacy - ${SITE.name}`,
    description:
      "Terms of service and privacy policy for Stremlist, the free Stremio addon for your watchlists and lists.",
    summary:
      "Terms of service and privacy policy for Stremlist, the free Stremio addon for your watchlists and lists.",
  },
} satisfies Record<string, PageHead>;

export function normalizedPath(path: string) {
  return path === "/" ? path : path.replace(/\/$/, "");
}

export function pageHead(path: string) {
  const normalized = normalizedPath(path);
  const heads = new Map<string, PageHead>(Object.entries(PAGE_HEADS));
  const head = heads.get(normalized);
  return head && { ...head, path: normalized };
}

export function markdownPath(path: string) {
  return path === "/" ? "/index.md" : `${path}.md`;
}
