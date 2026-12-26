import { ACCOUNT_KEY_SOURCE } from "@stremlist/shared/constants";

declare global {
  interface Window {
    /** The configuration that the page asked for before its JavaScript ran. */
    earlyConfig?: { accountKey: string; response: Promise<Response> };
  }
}

/**
 * Asks for the Account's configuration while the JavaScript still downloads.
 * A return from a sign-in page has an answer in its hash that comes first. Home
 * opens the account of `userId` only.
 */
export function earlyConfigScript(backendUrl: string) {
  const backend = JSON.stringify(backendUrl.replace(/\/$/, ""));
  return `{
const query = new URLSearchParams(location.search);
const accountKey = (location.pathname === "/" ? null : query.get("account")) ?? query.get("userId") ?? "";
if (!location.hash && /^(?:${ACCOUNT_KEY_SOURCE})$/.test(accountKey)) {
  const response = fetch(${backend} + "/" + encodeURIComponent(accountKey) + "/config");
  response.catch(() => {});
  window.earlyConfig = { accountKey, response };
}
}`;
}

/** Uses the early answer once. After a failure, it asks again. */
export function fetchWithEarlyConfig(accountKey: string) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const early = window.earlyConfig;
    delete window.earlyConfig;
    if (early?.accountKey === accountKey) {
      const response = await early.response.catch(() => null);
      if (response && response.status < 500) return response;
    }
    return fetch(input, init);
  };
}
