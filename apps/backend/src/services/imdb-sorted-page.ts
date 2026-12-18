import type { SortField, TitleType } from "@stremlist/shared/constants";
import type { StremioMeta } from "@stremlist/shared/stremio.types";
import { isProviderEnabled } from "../providers/kill-switch";
import { currentReadQueue } from "../providers/read-priority";
import { SourceUnavailableError } from "../providers/types";
import { CATALOG_PAGE_SIZE } from "./catalog-pages";
import type { CatalogSort } from "./catalog-sort";
import { sortCatalog } from "./catalog-sort";
import {
  IMDB_SHORT_TITLE_SLOTS,
  fetchImdbListSortIndex,
  fetchTitleBatch,
  type ImdbSortIndexField,
} from "./imdb-scraper";

const IMDB_PUBLIC_LIST_REF = /^(?:ls|ur)\d+$/u;

export const IMDB_SORTED_PAGE_INDEX_TIMEOUT_MS = 4_500;
export const IMDB_SORTED_PAGE_HYDRATE_TIMEOUT_MS = 3_000;
export const IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES = 32;
export const IMDB_SORTED_PAGE_MAX_IN_FLIGHT_HYDRATIONS = 64;

interface ImdbSortedPage {
  metas: StremioMeta[];
  total: number;
}

interface IndexRead {
  ref: string;
  fields: Set<ImdbSortIndexField> | null;
  pending: { fields: ImdbSortIndexField[]; signal?: AbortSignal }[];
  promise: Promise<StremioMeta[] | null>;
}

const inFlightIndexes = new Set<IndexRead>();
const inFlightHydrations = new Map<
  string,
  Promise<ReadonlyMap<string, StremioMeta> | null>
>();

export function hasImdbSortCapacity(ref: string) {
  return (
    inFlightIndexes.size + inFlightHydrations.size < IMDB_SHORT_TITLE_SLOTS ||
    [...inFlightIndexes].some((read) => read.ref === ref)
  );
}

const CALLER_ABORTED = Symbol("caller-aborted");

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(CALLER_ABORTED);
  return new Promise<T | typeof CALLER_ABORTED>((resolve, reject) => {
    const onAbort = () => resolve(CALLER_ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function withTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const { promise: timedOut, reject: onTimeout } =
    Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const reason = new DOMException("Timed out", "TimeoutError");
    controller.abort(reason);
    onTimeout(reason);
  }, timeoutMs);
  const work = run(controller.signal);
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

function deduplicateCandidates(metas: StremioMeta[]) {
  const seen = new Set<string>();
  const unique: StremioMeta[] = [];
  for (const meta of metas) {
    const key = `${meta.type}:${meta.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(meta);
  }
  return unique;
}

function loadSortIndex(ref: string, sort: CatalogSort, signal?: AbortSignal) {
  const fields = [sort.by, sort.tieBreak?.by].filter(
    (by): by is ImdbSortIndexField =>
      by !== undefined && by !== "random" && by !== "added_at",
  );
  for (const read of inFlightIndexes) {
    if (read.ref !== ref) continue;
    const sent = read.fields;
    if (sent && !fields.every((field) => sent.has(field))) continue;
    if (!sent) read.pending.push({ fields, signal });
    return read.promise;
  }
  if (inFlightIndexes.size >= IMDB_SORTED_PAGE_MAX_IN_FLIGHT_INDEXES)
    return Promise.resolve(null);

  const read: IndexRead = {
    ref,
    fields: null,
    pending: [{ fields, signal }],
    promise: Promise.resolve().then(async () => {
      try {
        const callers = read.pending.filter((call) => !call.signal?.aborted);
        read.pending.length = 0;
        if (!callers.length) return null;
        const requested = new Set(callers.flatMap((call) => call.fields));
        read.fields = requested;
        const raw = await withTimeout(
          IMDB_SORTED_PAGE_INDEX_TIMEOUT_MS,
          (timeout) => fetchImdbListSortIndex(ref, timeout, [...requested]),
        );
        return raw ? deduplicateCandidates(raw) : null;
      } catch (error) {
        if (error instanceof SourceUnavailableError) throw error;
        return null;
      } finally {
        inFlightIndexes.delete(read);
      }
    }),
  };
  inFlightIndexes.add(read);
  return read.promise;
}

function loadHydratedTitles(ids: string[]) {
  const key = JSON.stringify([...ids].sort());
  const existing = inFlightHydrations.get(key);
  if (existing) return existing;
  if (inFlightHydrations.size >= IMDB_SORTED_PAGE_MAX_IN_FLIGHT_HYDRATIONS) {
    return Promise.resolve(null);
  }

  const pending = (async () => {
    try {
      const batch = await withTimeout(
        IMDB_SORTED_PAGE_HYDRATE_TIMEOUT_MS,
        (signal) => fetchTitleBatch(ids, { signal }),
      );
      const byKey = new Map<string, StremioMeta>();
      for (const meta of batch) {
        const metaKey = `${meta.type}:${meta.id}`;
        if (!byKey.has(metaKey)) byKey.set(metaKey, meta);
      }
      return byKey;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inFlightHydrations.get(key) === pending) {
      inFlightHydrations.delete(key);
    }
  });
  void pending.catch(() => undefined);
  inFlightHydrations.set(key, pending);
  return pending;
}

function matchesSortField(
  field: SortField,
  expected: StremioMeta,
  actual: StremioMeta,
) {
  switch (field) {
    case "title":
      return actual.name === expected.name;
    case "year":
      return actual.releaseInfo === expected.releaseInfo;
    case "rating":
      return actual.imdbRating === expected.imdbRating;
    case "released":
      return actual.released === expected.released;
    case "runtime":
      return actual.runtime === expected.runtime;
    case "added_at":
    case "random":
      return true;
  }
}

/**
 * Cold-path fast read of the exact first 100 metas for a global sort of a
 * public IMDb `ls`/`ur` list without R2 cache:
 * 1. Reads all lightweight index pages under one deadline.
 * 2. Validates public visibility, completeness, and deduplication.
 * 3. Runs `sortCatalog` on the full movie+series index before filtering `type`.
 * 4. Hydrates only the <= 100 winning IDs via `TitlesById` and checks parity.
 *
 * Preserves `SourceUnavailableError("private" | "not_found")`. Returns `null`
 * whenever fallback to the full paginated scraper is required.
 */
export async function readImdbSortedPage(
  sourceRef: string,
  type: TitleType,
  sort: CatalogSort,
  generation: string,
) {
  if (!isProviderEnabled("imdb")) return null;
  if (!IMDB_PUBLIC_LIST_REF.test(sourceRef)) return null;
  if ((sort.by === "random" || sort.tieBreak?.by === "random") && !generation) {
    return null;
  }

  const callerSignal = currentReadQueue().refreshSignal;
  if (callerSignal?.aborted) return null;

  const indexResult = await awaitWithSignal(
    loadSortIndex(sourceRef, sort, callerSignal),
    callerSignal,
  );
  if (indexResult === CALLER_ABORTED || indexResult === null) return null;

  const total = indexResult.length;
  const ordered = sortCatalog(indexResult, sort, generation);
  const winners: StremioMeta[] = [];
  for (const candidate of ordered) {
    if (candidate.type !== type) continue;
    winners.push(candidate);
    if (winners.length >= CATALOG_PAGE_SIZE) break;
  }
  if (winners.length === 0)
    return { metas: [], total } satisfies ImdbSortedPage;
  if (callerSignal?.aborted) return null;

  const hydratedResult = await awaitWithSignal(
    loadHydratedTitles(winners.map((winner) => winner.id)),
    callerSignal,
  );
  if (hydratedResult === CALLER_ABORTED || hydratedResult === null) return null;

  const metas: StremioMeta[] = [];
  for (const winner of winners) {
    const hydrated = hydratedResult.get(`${winner.type}:${winner.id}`);
    if (!hydrated) return null;
    if (!matchesSortField(sort.by, winner, hydrated)) return null;
    if (
      sort.tieBreak &&
      !matchesSortField(sort.tieBreak.by, winner, hydrated)
    ) {
      return null;
    }
    metas.push({ ...hydrated });
  }

  return { metas, total } satisfies ImdbSortedPage;
}
