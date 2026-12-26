import { canPreloadUnasked } from "./page-loading";

/** The files of a page did not download. */
export class PageDownloadError extends Error {}

function downloaded<Page>(page: Promise<Page>) {
  return page.catch((cause: unknown) => {
    throw new PageDownloadError("A page did not download.", { cause });
  });
}

/** Each page downloads on its own. */
export const loadHome = () => downloaded(import("../pages/Home"));
export const loadConfigure = () =>
  downloaded(import("../pages/ConfigureRoute"));
export const loadTerms = () => downloaded(import("../pages/Terms"));
export const loadChangelog = () => downloaded(import("../pages/Changelog"));

function preload(load: () => Promise<unknown>) {
  load().catch(() => {});
}

/**
 * For a user who is about to open the page, such as on pointer or focus. It
 * fails silently: the navigation itself reports the failure.
 */
export const preloadHome = () => preload(loadHome);
export const preloadConfigure = () => preload(loadConfigure);
export const preloadTerms = () => preload(loadTerms);
export const preloadChangelog = () => preload(loadChangelog);

const IDLE_WAIT_MS = 1_000;

/**
 * Downloads Configure as soon as Home has rendered and the browser is idle.
 * It does not wait for the images of Home, which can take seconds on a slow
 * connection while the user already goes on to Configure. Safari has no
 * requestIdleCallback and starts at once.
 */
export function preloadConfigureWhenIdle() {
  if (!canPreloadUnasked(navigator.connection)) return () => {};
  if (!("requestIdleCallback" in window)) {
    preloadConfigure();
    return () => {};
  }
  const idle = requestIdleCallback(preloadConfigure, { timeout: IDLE_WAIT_MS });
  return () => cancelIdleCallback(idle);
}
