import type { ConfigList } from "@stremlist/shared/stremio.types";
import type { KnownAuthorizations } from "./connection-identity";
import { getCachedListSummary } from "./list-cache";
import { sourceCaches } from "./merged-lists";

/**
 * The Lists with the genres of their cached Titles: for the types that each
 * List shows (`availableGenres`, the manifest genre options) and for each of
 * its Source lists (`sourceGenres`, so the configure page can tell which
 * genres a Source list brings).
 */
export async function withAvailableGenres(
  lists: ConfigList[],
  authorizations?: KnownAuthorizations,
) {
  return Promise.all(
    lists.map(async (list) => {
      const summaries = await Promise.all(
        sourceCaches(list).map(({ source, cacheKey }) =>
          getCachedListSummary(cacheKey, source, authorizations),
        ),
      );
      const genres = summaries.flatMap((summary) =>
        !summary
          ? []
          : list.displayMode === "split" || list.displayMode === "mixed"
            ? [...summary.movie, ...summary.series]
            : summary[list.displayMode],
      );
      return {
        ...list,
        availableGenres: [...new Set(genres)].sort(),
        sourceGenres: summaries,
      };
    }),
  );
}
