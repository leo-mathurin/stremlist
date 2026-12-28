import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build, type UserConfig } from "vite";

type RenderPage = (path: string) => Promise<string>;

function isRenderer(module: unknown): module is { renderPage: RenderPage } {
  return (
    typeof module === "object" &&
    module !== null &&
    "renderPage" in module &&
    typeof module.renderPage === "function"
  );
}

/** Builds the app for Node and gives the function that renders its pages. */
export async function loadRenderer(
  root: string,
  config: Pick<UserConfig, "define" | "resolve">,
) {
  const result = await build({
    ...config,
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [react()],
    build: {
      ssr: "src/prerender.tsx",
      write: false,
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  if (!("output" in result)) throw new Error("The page renderer has no output");
  const file = path.join(
    root,
    "node_modules",
    `.stremlist-prerender-${process.pid}.mjs`,
  );
  await writeFile(file, result.output[0].code);
  try {
    const module: unknown = await import(pathToFileURL(file).href);
    if (!isRenderer(module)) throw new Error("The page renderer is missing");
    return module.renderPage;
  } finally {
    await rm(file, { force: true });
  }
}
