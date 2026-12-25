import type { ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";
import { SITE } from "../src/content/site";
import { headTags } from "../src/lib/seo";
import {
  aiRequestPath,
  handleAiRequest,
  htmlHeaders,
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

/**
 * Lets the browser download a page's own files together with the entry,
 * instead of after the entry has run. The entry's files are already in the
 * document.
 */
export function preloadPage(
  html: string,
  path: string,
  outputs: readonly BuildOutput[],
) {
  const module = PAGE_MODULES.get(path);
  if (!module) return html;
  const chunks = outputs.filter((output) => output.type === "chunk");
  const page = chunks.find((chunk) => chunk.facadeModuleId?.endsWith(module));
  if (!page) throw new Error(`${module} has no chunk of its own`);
  const files = new Set([page.fileName]);
  for (const file of files)
    for (const imported of chunks.find((chunk) => chunk.fileName === file)
      ?.imports ?? [])
      files.add(imported);
  const links = [...files]
    .filter((file) => !html.includes(`/${file}"`))
    .map((file) => `<link rel="modulepreload" crossorigin href="/${file}">`);
  return html.replace("</head>", `  ${links.join("\n    ")}\n  </head>`);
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

export function aiPages(backendUrl: string) {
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
        if (page)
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
      handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset" || typeof index.source !== "string")
          throw new Error("Missing frontend index.html");
        const template = index.source;
        const outputs = Object.values(bundle);
        index.source = preloadPage(pageHtml(template, "/"), "/", outputs);
        for (const page of listMarkdownRoutes().filter(
          (page) => page.path !== "/",
        )) {
          this.emitFile({
            type: "asset",
            fileName: `${page.path.slice(1)}/index.html`,
            source: preloadPage(
              pageHtml(template, page.path),
              page.path,
              outputs,
            ),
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
            pageHtml(template, "/configure"),
            "/configure",
            outputs,
          ),
        });
      },
    },
  } satisfies Plugin;
}
