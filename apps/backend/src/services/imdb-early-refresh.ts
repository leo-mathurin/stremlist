import type { ConfigList } from "@stremlist/shared/stremio.types";
import { scheduleBackgroundTask } from "../lib/background";
import type { AccountContext } from "./account-context";
import { visibleLists } from "./accounts";
import { isPublicImdbStaleRefreshSource } from "./imdb-stale-refresh";
import { warmNewTitles } from "./list-prewarm";
import { needsDigitalReleases, refreshExpiredImdbCatalogs } from "./lists";
import { sourceCaches } from "./merged-lists";

const EARLY_REFRESH_LIMIT = 6;

/**
 * Read an Account's expired public IMDb lists again before Stremio opens
 * them. An expired list otherwise waits for IMDb to confirm that it is still
 * public. Without `opened`, every List counts; with it, only the others.
 * Nothing waits for this work, and a List without a cached Catalog is left
 * to its first opening.
 */
export function refreshImdbListsEarly(
  { access, lists }: AccountContext,
  opened?: ConfigList,
) {
  const { account } = access;
  const viewer = access.via === "private" ? account.id : null;
  const targets = visibleLists(access, lists)
    .filter((list) => list.id !== opened?.id)
    .flatMap((list) =>
      sourceCaches(list)
        .filter(({ source }) => isPublicImdbStaleRefreshSource(source))
        .map((cache) => ({ list, ...cache })),
    );
  if (targets.length === 0) return;
  scheduleBackgroundTask(() =>
    refreshExpiredImdbCatalogs(
      targets.map(({ list, source, cacheKey }) => ({
        accountId: account.id,
        allowConnection: access.via === "private",
        policy: "catalog",
        listId: list.id,
        digitalReleases: needsDigitalReleases(list),
        source: { provider: source.provider, sourceRef: source.sourceRef },
        cacheKey,
        onNewTitles: warmNewTitles(list, account, viewer),
      })),
      EARLY_REFRESH_LIMIT,
    ),
  );
}
