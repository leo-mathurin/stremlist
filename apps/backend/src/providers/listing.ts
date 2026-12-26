/**
 * Sort by a date ascending (oldest first, the canonical order). The sort is
 * stable, so items with the same or no date keep the Provider's order.
 */
export function oldestFirst<T>(
  items: T[],
  dateOf: (item: T) => string | null | undefined,
) {
  const time = (item: T) => {
    const value = dateOf(item);
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  return items
    .map((item, index) => ({ item, index, at: time(item) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1))
    .map(({ item }) => item);
}

/** The Source lists of an optional section, or none when its read fails. */
export async function optionalListing<T>(
  name: string,
  listing: Promise<T[] | null>,
) {
  try {
    return (await listing) ?? [];
  } catch (error) {
    console.error(
      `Listing ${name} failed:`,
      error instanceof Error ? error.message : error,
    );
    return [];
  }
}
