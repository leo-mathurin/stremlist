import type { ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";
import { EARLY_INPUT_SCRIPT } from "../src/lib/early-input";
import { SITE } from "../src/content/site";
import { headTags } from "../src/lib/seo";
import {
  aiRequestPath,
  handleAiRequest,
  htmlHeaders,
  opensAccount,
} from "../src/lib/md/http";
import { getMarkdownPage, listMarkdownRoutes } from "../src/lib/md/registry";

function attribute(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function pageHtml(html: string, path: string) {
  const page = getMarkdownPage(path);
  const tags = headTags(path)
    .filter(
      (tag) => page || tag.tag !== "link" || tag.attrs.rel !== "canonical",
    )
    .map((tag) => {
      const attrs = Object.entries(tag.attrs)
        .map(([key, value]) => `${key}="${attribute(value)}"`)
        .join(" ");
      const open = `<${tag.tag}${attrs ? ` ${attrs}` : ""} data-page-head="">`;
      return "content" in tag
        ? `${open}${tag.tag === "script" ? tag.content : attribute(tag.content)}</${tag.tag}>`
        : open;
    })
    .join("\n    ");
  return html
    .replaceAll("__SITE_NAME__", attribute(SITE.name))
    .replace(
      /<(title|meta|link|script)\b[^>]*\bdata-page-head(?:="")?[^>]*>(?:[\s\S]*?<\/\1>)?/g,
      "",
    )
    .replace("<!-- page-head -->", `${tags}\n    <!-- page-head -->`);
}

const EMPTY_ROOT = '<div id="root"></div>';
const STYLESHEET = /<link rel="stylesheet"[^>]* href="\/([^"]+\.css)">/;

/**
 * Puts the rendered page and its styles in the HTML, so the page shows with
 * its first download and before its JavaScript.
 */
export function prerenderedHtml(
  html: string,
  markup: string,
  readAsset: (fileName: string) => string,
) {
  const stylesheet = STYLESHEET.exec(html);
  if (!html.includes(EMPTY_ROOT) || !stylesheet || !markup.includes("<h1"))
    throw new Error("A public page could not be put in its HTML.");
  const styles = readAsset(stylesheet[1]);
  return html
    .replace(stylesheet[0], () => `<style>${styles}</style>`)
    .replace(
      EMPTY_ROOT,
      () =>
        `<script>${EARLY_INPUT_SCRIPT}</script>\n    <div id="root">${markup}</div>`,
    );
}

async function sendAiResponse(
  request: Request,
  backendUrl: string,
  res: ServerResponse,
) {
  const response = await handleAiRequest(request, backendUrl);
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

export function aiPages(
  backendUrl: string,
  loadRenderer: () => Promise<(path: string) => Promise<string>>,
) {
  const configure = (
    server: Pick<ViteDevServer, "middlewares">,
    built = false,
  ) => {
    server.middlewares.use((req, res, next) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (value) headers.set(key, value.join(", "));
      }
      const request = new Request(url, { method: req.method, headers });
      if (aiRequestPath(request) !== null) {
        sendAiResponse(request, backendUrl, res).catch(next);
        return;
      }
      for (const [key, value] of Object.entries(htmlHeaders(url.pathname)))
        res.setHeader(key, value);
      if (built) {
        const page = getMarkdownPage(url.pathname);
        if (page && opensAccount(url)) req.url = "/configure/index.html";
        else if (page)
          req.url =
            page.path === "/" ? "/index.html" : `${page.path}/index.html`;
        else if (url.pathname === "/configure")
          req.url = "/configure/index.html";
        else if (!url.pathname.split("/").at(-1)?.includes("."))
          req.url = "/404.html";
      }
      next();
    });
  };
  return {
    name: "ai-readable-pages",
    configureServer: configure,
    configurePreviewServer(server) {
      configure(server, true);
    },
    transformIndexHtml(html, context) {
      return pageHtml(
        html,
        new URL(context.originalUrl ?? "/", "http://localhost").pathname,
      );
    },
    generateBundle: {
      order: "post",
      async handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string")
          throw new Error("Missing frontend index.html");
        const template = index.source;
        const render = await loadRenderer();
        const readAsset = (fileName: string) => {
          const asset = bundle[fileName];
          if (asset?.type !== "asset")
            throw new Error(`Missing frontend asset ${fileName}`);
          return asset.source.toString();
        };
        const pageWithContent = async (path: string) =>
          prerenderedHtml(
            pageHtml(template, path),
            await render(path),
            readAsset,
          );
        index.source = await pageWithContent("/");
        for (const page of listMarkdownRoutes().filter(
          (page) => page.path !== "/",
        )) {
          this.emitFile({
            type: "asset",
            fileName: `${page.path.slice(1)}/index.html`,
            source: await pageWithContent(page.path),
          });
        }
        this.emitFile({
          type: "asset",
          fileName: "404.html",
          source: pageHtml(template, "/404"),
        });
        this.emitFile({
          type: "asset",
          fileName: "configure/index.html",
          source: pageHtml(template, "/configure"),
        });
      },
    },
  } satisfies Plugin;
}
