const RELOADED = "stremlist:page-reloaded";

/**
 * Whether a page that did not download should reload by itself. A tab from
 * before a release asks for files that no longer exist, and a reload gets the
 * new ones. When the reload does not help, the user decides: the next
 * automatic reload is possible only after `allowAutomaticReload`. A storage
 * that is missing or that forgets never permits one, so a tab cannot loop.
 * Offline, a reload would replace the page with a browser error.
 */
export function claimAutomaticReload(
  storage: () => Pick<Storage, "getItem" | "setItem">,
  online: boolean,
) {
  if (!online) return false;
  try {
    const tab = storage();
    if (tab.getItem(RELOADED) !== null) return false;
    tab.setItem(RELOADED, "1");
    return tab.getItem(RELOADED) !== null;
  } catch {
    return false;
  }
}

/** A page opened, so a later one that does not download can reload again. */
export function allowAutomaticReload(
  storage: () => Pick<Storage, "removeItem">,
) {
  try {
    storage().removeItem(RELOADED);
  } catch {
    return;
  }
}

const REFRESH_LIMIT_MS = 8_000;

/**
 * Asks the network for the files of the page, before a reload. Safari keeps a
 * failed download in memory and gives it to the reloaded page, which then
 * fails without a request. It never throws and ends after a time limit: the
 * reload must follow in every case.
 */
export async function refreshPageFiles(
  files: string[],
  request: (file: string, init: RequestInit) => Promise<Response>,
) {
  await Promise.allSettled(
    files.map(async (file) => {
      const response = await request(file, {
        cache: "no-cache",
        signal: AbortSignal.timeout(REFRESH_LIMIT_MS),
      });
      await response.arrayBuffer();
    }),
  );
}

interface ConnectionHints {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
}

/** False when an unrequested download could slow the user down or cost them. */
export function canPreloadUnasked(connection: ConnectionHints | undefined) {
  if (connection?.saveData) return false;
  return !connection?.effectiveType?.endsWith("2g");
}
