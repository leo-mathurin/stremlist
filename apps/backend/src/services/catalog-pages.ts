import type { SourceId } from "@stremlist/shared/providers";
import { isProviderEnabled } from "../providers/kill-switch";

export const CATALOG_PAGE_SIZE = 100;
export const LARGE_CATALOG_SIZE = 1000;

/** Only sources that expose their first page in display order without credentials. */
export function canPreparePage({ provider, sourceRef }: SourceId) {
  return (
    isProviderEnabled(provider) &&
    ((provider === "imdb" && /^(?:ls|ur)\d+$/u.test(sourceRef)) ||
      (provider === "letterboxd" &&
        /^users\/[^/]+\/lists\/[^/]+$/u.test(sourceRef)))
  );
}
