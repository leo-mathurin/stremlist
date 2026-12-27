import {
  PROVIDER_IDS,
  PROVIDERS,
} from "../../../../../packages/shared/src/providers";
import { VERSIONS } from "../../content/changelog";
import {
  HOME,
  STEPS,
  FEATURES,
  FIND_PLACES,
  TROUBLESHOOTING,
} from "../../content/home";
import { LEGAL_SECTIONS, LEGAL_UPDATED } from "../../content/terms";
import { PAGE_HEADS, normalizedPath } from "../../content/page-heads";
import type { PageHead } from "../../content/page-heads";
import { SITE, absoluteUrl } from "../../content/site";
import { date, heading, link, list, table, text } from "./format";

interface RenderContext {
  userCount: number | null;
}

interface MarkdownPage extends PageHead {
  path: string;
  title: string;
  updated: string;
  section: "Core pages" | "Optional";
  render: (context: RenderContext) => string;
}

/** HTML routes without a Markdown page, each with the reason. */
export interface SkippedHtmlRoutes {
  readonly [path: string]: string;
}

export const SKIPPED_HTML_ROUTES: SkippedHtmlRoutes = {
  "/configure": "Noindex configuration page with private Account data.",
  "*": "Noindex error page for unknown routes.",
};

/** Real Markdown files bypass suffix handling; none exist in this app today. */
export const PASSTHROUGH_MARKDOWN_ROUTES: readonly string[] = [];

export const PRIVATE_PATHS = [
  "/configure",
  "/api/",
  "/oauth/",
  "/*/configure",
  "/*/actions/",
  "/*/manifest.json",
  "/*/catalog/",
  "/*/meta/",
  "/*/stream/",
  "/admin",
  "/dashboard",
  "/auth",
];

function home({ userCount }: RenderContext) {
  return [
    text(HOME.intro),
    ...(userCount === null
      ? []
      : [
          `${userCount.toLocaleString("en")} ${userCount === 1 ? "person uses" : "people use"} ${SITE.name}.`,
        ]),
    heading(2, HOME.providersTitle),
    text(HOME.providersLead),
    table(
      ["Provider", "Availability"],
      PROVIDER_IDS.map((id) => [
        PROVIDERS[id].label,
        PROVIDERS[id].availability === "available" ? "Available" : "Soon",
      ]),
    ),
    heading(2, HOME.pasteTitle),
    text(HOME.pasteBody),
    heading(2, HOME.connectTitle),
    text(HOME.connectBody),
    heading(2, HOME.previewTitle),
    text(HOME.previewLead),
    heading(2, HOME.stepsTitle),
    ...STEPS.map(
      ([title, body], index) =>
        `${index + 1}. **${text(title)}**: ${text(body)}`,
    ),
    heading(2, HOME.featuresTitle),
    ...FEATURES.flatMap(([title, body]) => [heading(3, title), text(body)]),
    `${text(HOME.nuvio)} ${link("Nuvio", SITE.nuvio)}. ${text(HOME.nuvioTail)}`,
    heading(2, HOME.findTitle),
    text(HOME.findLead),
    list(
      FIND_PLACES.map(([title, body]) => `**${text(title)}**: ${text(body)}`),
    ),
    `${text(HOME.addonManager)} ${link("Stremio Addon Manager", SITE.addonManager)}.`,
    heading(2, HOME.troubleshootingTitle),
    text(HOME.troubleshootingLead),
    ...TROUBLESHOOTING.flatMap(([question, answer]) => [
      heading(3, question),
      text(answer),
    ]),
    `${text(HOME.disclaimer)} ${link("terms and privacy policy", "/terms")}.`,
  ].join("\n\n");
}

function terms() {
  return [
    "How Stremlist works, what it stores, and what you can ask for.",
    ...LEGAL_SECTIONS.flatMap((section) => [
      heading(2, section.label),
      `Last updated: ${LEGAL_UPDATED}`,
      ...section.clauses.flatMap((clause) => [
        heading(3, clause.title),
        ...clause.blocks.map((block) =>
          typeof block === "string"
            ? block
                .split(SITE.contact)
                .map(text)
                .join(link(SITE.contact, `mailto:${SITE.contact}`))
            : list(
                block.map(
                  (item) => `**${text(item.label)}** ${text(item.text)}`,
                ),
              ),
        ),
      ]),
    ]),
  ].join("\n\n");
}

function changelog() {
  return [
    "A history of updates and improvements to Stremlist.",
    ...VERSIONS.flatMap((version) => [
      heading(2, version.version),
      date(version.date),
      list(
        version.changes.map(
          (change) => `**${text(change.label)}**: ${text(change.text)}`,
        ),
      ),
    ]),
  ].join("\n\n");
}

const pages: readonly MarkdownPage[] = [
  {
    ...PAGE_HEADS["/"],
    path: "/",
    title: HOME.title,
    updated: "2026-11-09",
    section: "Core pages",
    render: home,
  },
  {
    ...PAGE_HEADS["/changelog"],
    path: "/changelog",
    title: "Changelog",
    updated: date(VERSIONS[0].date),
    section: "Core pages",
    render: changelog,
  },
  {
    ...PAGE_HEADS["/terms"],
    path: "/terms",
    title: "Terms and privacy",
    updated: LEGAL_UPDATED,
    section: "Optional",
    render: terms,
  },
];

export function listMarkdownRoutes() {
  return pages;
}

export function getMarkdownPage(path: string) {
  const normalized = normalizedPath(path);
  return pages.find((page) => page.path === normalized);
}

export function renderMarkdownPage(page: MarkdownPage, context: RenderContext) {
  return (
    [
      heading(1, page.title),
      `> ${text(page.description)}`,
      `Canonical: ${absoluteUrl(page.path)}\nLast updated: ${page.updated}`,
      page.render(context),
      heading(2, "Related"),
      list(
        pages
          .filter((related) => related.path !== page.path)
          .map((related) => link(related.title, related.path)),
      ),
    ].join("\n\n") + "\n"
  );
}
