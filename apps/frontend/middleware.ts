import { aiRequestPath, htmlHeaders, opensAccount } from "./src/lib/md/http";
import { getMarkdownPage } from "./src/lib/md/registry";

export const config = {
  runtime: "nodejs",
  matcher: [
    "/((?!assets/|providers/|_next/|\\.well-known/|@|src/|node_modules/).*)",
  ],
};

export default function middleware(request: Request) {
  const url = new URL(request.url);
  const source = aiRequestPath(request);
  if (source !== null) {
    const destination = new URL("/api/ai", request.url);
    destination.searchParams.set("source", source);
    if (opensAccount(url)) destination.searchParams.set("private", "1");
    return new Response(null, {
      headers: { "x-middleware-rewrite": destination.href },
    });
  }
  const page = getMarkdownPage(url.pathname);
  const headers = htmlHeaders(url.pathname);
  if (opensAccount(url)) headers["X-Robots-Tag"] = "noindex, nofollow";
  if (page)
    headers["x-middleware-rewrite"] = new URL(
      opensAccount(url)
        ? "/configure/index.html"
        : page.path === "/"
          ? "/index.html"
          : `${page.path}/index.html`,
      request.url,
    ).href;
  else headers["x-middleware-next"] = "1";
  return new Response(null, { headers });
}
