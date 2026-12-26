import type { ComponentType } from "react";
import { createRoutesFromElements, matchRoutes, Route } from "react-router";
import { RootLayout } from "./App";
import { allowAutomaticReload } from "./lib/page-loading";
import { loadChangelog, loadConfigure, loadHome, loadTerms } from "./lib/pages";
import NotFound from "./pages/NotFound";
import PageError from "./pages/PageError";

function page(load: () => Promise<{ default: ComponentType }>) {
  return async () => {
    const { default: Component } = await load();
    allowAutomaticReload(() => sessionStorage);
    return { Component };
  };
}

export const routes = createRoutesFromElements(
  <Route
    element={<RootLayout />}
    errorElement={<PageError />}
    hydrateFallbackElement={<></>}
  >
    <Route path="/" lazy={page(loadHome)} />
    <Route path="/terms" lazy={page(loadTerms)} />
    <Route path="/changelog" lazy={page(loadChangelog)} />
    <Route path="/configure" lazy={page(loadConfigure)} />
    <Route path="*" element={<NotFound />} />
  </Route>,
);

/**
 * Loads the page of an address into its route, so the first render has it. A
 * page that is already in the HTML would otherwise disappear while its files
 * download. False when they did not: the router then tries again and shows
 * the error.
 */
export async function loadFirstPage(pathname: string) {
  try {
    for (const { route } of matchRoutes(routes, pathname) ?? []) {
      if (typeof route.lazy !== "function") continue;
      Object.assign(route, await route.lazy(), { lazy: undefined });
    }
    return true;
  } catch {
    return false;
  }
}
