import type { ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";
import { earlyConfigScript } from "../src/lib/early-config";
import { EARLY_INPUT_SCRIPT } from "../src/lib/early-input";
import { SITE } from "../src/content/site";
import { canPreloadUnasked } from "../src/lib/page-loading";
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

function configureHtml(html: string, backendUrl: string) {
  return pageHtml(html, "/configure").replace(
    "<head>",
    () => `<head>\n    <script>${earlyConfigScript(backendUrl)}</script>`,
  );
}

type BuildOutput =
  | { type: "asset" }
  | {
      type: "chunk";
      fileName: string;
      facadeModuleId: string | null;
      imports: readonly string[];
    };

const PAGE_MODULES = new Map([
  ["/", "src/pages/Home.tsx"],
  ["/configure", "src/pages/ConfigureRoute.tsx"],
  ["/terms", "src/pages/Terms.tsx"],
  ["/changelog", "src/pages/Changelog.tsx"],
]);

const NEXT_PAGE = new Map([["/", "/configure"]]);

function pageFiles(path: string, outputs: readonly BuildOutput[]) {
  const module = PAGE_MODULES.get(path);
  if (!module) return [];
  const chunks = outputs.filter((output) => output.type === "chunk");
  const page = chunks.find((chunk) => chunk.facadeModuleId?.endsWith(module));
  if (!page) throw new Error(`${module} has no chunk of its own`);
  const files = new Set([page.fileName]);
  for (const file of files)
    for (const imported of chunks.find((chunk) => chunk.fileName === file)
      ?.imports ?? [])
      files.add(imported);
  return [...files];
}

function downloadAfterPage(own: string[], next: string[]) {
  const missing = new Set(own);
  const observer = new PerformanceObserver((list) => {
    for (const { name } of list.getEntries())
      missing.delete(new URL(name).pathname);
    if (missing.size > 0) return;
    observer.disconnect();
    for (const file of next) {
      const link = document.createElement("link");
      link.rel = "modulepreload";
      link.crossOrigin = "";
      link.setAttribute("fetchpriority", "low");
      link.href = file;
      document.head.append(link);
    }
  });
  observer.observe({ type: "resource", buffered: true });
}

/**
 * Lets the browser download a page's own files together with the entry,
 * instead of after the entry has run. The entry's files are already in the
 * document. Home leads to Configure: an inline script downloads its files,
 * without running them, once the browser has those of Home. The first render
 * then keeps the CPU while the connection is free. The script is the source
 * text of `downloadAfterPage`, which can use nothing from this module.
 */
export function preloadPage(
  html: string,
  path: string,
  outputs: readonly BuildOutput[],
) {
  const files = pageFiles(path, outputs);
  if (files.length === 0) return html;
  const links = files
    .filter((file) => !html.includes(`/${file}"`))
    .map((file) => `<link rel="modulepreload" crossorigin href="/${file}">`);
  const later = pageFiles(NEXT_PAGE.get(path) ?? "", outputs)
    .filter((file) => !files.includes(file) && !html.includes(`/${file}"`))
    .map((file) => `/${file}`);
  if (later.length > 0)
    links.push(
      `<script>if ((${String(canPreloadUnasked)})(navigator.connection)) (${String(downloadAfterPage)})(${JSON.stringify(files.map((file) => `/${file}`))}, ${JSON.stringify(later)})</script>`,
    );
  return html.replace("</head>", () => `  ${links.join("\n    ")}\n  </head>`);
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
  backendUrlInBrowser: string,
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
      const { pathname } = new URL(
        context.originalUrl ?? "/",
        "http://localhost",
      );
      return pathname === "/configure" && context.server
        ? configureHtml(html, backendUrlInBrowser)
        : pageHtml(html, pathname);
    },
    generateBundle: {
      order: "post",
      async handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string")
          throw new Error("Missing frontend index.html");
        const template = index.source;
        const outputs = Object.values(bundle);
        const render = await loadRenderer();
        const readAsset = (fileName: string) => {
          const asset = bundle[fileName];
          if (asset?.type !== "asset")
            throw new Error(`Missing frontend asset ${fileName}`);
          return asset.source.toString();
        };
        const pageWithContent = async (path: string) =>
          prerenderedHtml(
            preloadPage(pageHtml(template, path), path, outputs),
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
          source: preloadPage(
            configureHtml(template, backendUrlInBrowser),
            "/configure",
            outputs,
          ),
        });
      },
    },
  } satisfies Plugin;
}
