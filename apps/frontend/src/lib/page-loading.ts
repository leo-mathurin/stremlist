const RELOADED_AT = "stremlist:page-reloaded-at";
const RELOAD_AGAIN_MS = 60_000;

/**
 * Whether a page that did not download should reload by itself. A tab from
 * before a release asks for files that no longer exist, and a reload gets the
 * new ones. A second failure within a minute has another cause, so the user
 * decides. Offline, a reload would replace the page with a browser error.
 */
export function claimAutomaticReload({
  storage,
  online,
  now,
}: {
  storage: Pick<Storage, "getItem" | "setItem">;
  online: boolean;
  now: number;
}) {
  if (!online) return false;
  if (now - Number(storage.getItem(RELOADED_AT) ?? 0) < RELOAD_AGAIN_MS)
    return false;
  storage.setItem(RELOADED_AT, String(now));
  return true;
}

interface ConnectionHints {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
}

/** False when an unrequested download could slow the user down or cost them. */
export function canPreloadUnasked(connection: ConnectionHints | undefined) {
  if (connection?.saveData) return false;
  return (connection?.effectiveType ?? "4g") === "4g";
}
