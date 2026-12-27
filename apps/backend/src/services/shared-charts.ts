import { isChartId } from "@stremlist/shared/imdb-charts";
import { sourceKey } from "@stremlist/shared/list-merge";
import { PUBLIC_SOURCES } from "@stremlist/shared/providers";
import type { SourceId } from "@stremlist/shared/providers";
import { simklGenreChartOf } from "@stremlist/shared/simkl-charts";
import { z } from "zod";
import {
  isPreconditionFailed,
  readJson,
  readJsonVersion,
  writeJson,
} from "../lib/r2-json";
import type { SourceEntry } from "../providers/types";
import { sourceMetasSchema } from "./list-cache";
import type { BuiltCatalog } from "./lists";

const FORMAT_VERSION = 1;
const READ_TIMEOUT_MS = 500;
const WRITE_ATTEMPTS = 3;

const sharedChartSchema = z.object({
  version: z.literal(FORMAT_VERSION),
  source: z.string(),
  fetchedAt: z.number(),
  complete: z.boolean(),
  metas: sourceMetasSchema,
  entries: z.array(
    z.object({
      entry: z.custom<SourceEntry>(
        (value) => typeof value === "object" && value !== null,
      ),
      imdbId: z.string().optional(),
      unresolved: z.literal(true).optional(),
    }),
  ),
  withoutMetadata: z.number(),
});

/**
 * Whether a Source list is a public chart: the same Titles for everybody,
 * read without a Connection. A list or a watchlist of a user is not one, even
 * a public one, because its owner can make it private.
 */
export function isSharedChart({ provider, sourceRef }: SourceId) {
  if (provider === "imdb") return isChartId(sourceRef);
  if (provider === "simkl" && simklGenreChartOf(sourceRef)) return true;
  return (PUBLIC_SOURCES[provider] ?? []).some(({ ref }) => ref === sourceRef);
}

function chartKey(source: SourceId) {
  return `charts/v${FORMAT_VERSION}/${encodeURIComponent(sourceKey(source))}.json`;
}

/**
 * The last Catalog that any Account built for this chart, fresh or not, or
 * null. A slow or failed read is a miss, so the Provider answers instead.
 */
export async function readSharedChart(source: SourceId) {
  try {
    const stored = await readJson(
      chartKey(source),
      sharedChartSchema,
      AbortSignal.timeout(READ_TIMEOUT_MS),
    );
    if (stored?.source !== sourceKey(source)) return null;
    const built: BuiltCatalog = {
      data: { metas: stored.metas },
      deferred: 0,
      unresolvedEntries: stored.entries.flatMap(({ entry, unresolved }) =>
        unresolved ? [entry] : [],
      ),
      withoutMetadata: stored.withoutMetadata,
      snapshot: {
        entries: stored.entries.map(({ entry }) => entry),
        complete: stored.complete,
        fetchedAt: stored.fetchedAt,
      },
      imdbIds: new Map(
        stored.entries.flatMap(({ entry, imdbId }) =>
          imdbId ? [[entry, imdbId] as const] : [],
        ),
      ),
    };
    return { built, fetchedAt: stored.fetchedAt };
  } catch (error) {
    console.warn(
      `Reading the shared chart ${sourceKey(source)} failed:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

async function storedVersion(key: string) {
  try {
    const stored = await readJsonVersion(key);
    if (!stored) return { etag: null, fetchedAt: 0 };
    const parsed = sharedChartSchema.safeParse(stored.value);
    return {
      etag: stored.etag,
      fetchedAt: parsed.success ? parsed.data.fetchedAt : 0,
    };
  } catch (error) {
    if (error instanceof SyntaxError) return { etag: undefined, fetchedAt: 0 };
    throw error;
  }
}

async function replaceOlder(
  key: string,
  chart: z.input<typeof sharedChartSchema>,
) {
  for (let attempt = 1; ; attempt++) {
    const { etag, fetchedAt } = await storedVersion(key);
    if (fetchedAt > chart.fetchedAt) return;
    try {
      await writeJson(key, chart, etag === undefined ? undefined : { etag });
      return;
    } catch (error) {
      if (!isPreconditionFailed(error) || attempt === WRITE_ATTEMPTS)
        throw error;
    }
  }
}

/**
 * Keep a finished Catalog of a chart for the other Accounts, unless they
 * already have a newer one.
 */
export async function writeSharedChart(
  source: SourceId,
  built: BuiltCatalog,
  readAt: number,
) {
  const { snapshot, data } = built;
  if (
    snapshot.interrupted ||
    snapshot.hasMore ||
    built.deferred > 0 ||
    data.metas.length === 0 ||
    data.metas.some((meta) => meta.fallbackDetails)
  ) {
    return;
  }
  const unresolved = new Set(built.unresolvedEntries);
  const chart: z.input<typeof sharedChartSchema> = {
    version: FORMAT_VERSION,
    source: sourceKey(source),
    fetchedAt: snapshot.fetchedAt ?? readAt,
    complete: snapshot.complete,
    metas: data.metas,
    entries: snapshot.entries.map((entry) => {
      const { meta: _, ...withoutMeta } = entry;
      const imdbId = built.imdbIds.get(entry);
      return {
        entry: withoutMeta,
        ...(imdbId ? { imdbId } : {}),
        ...(unresolved.has(entry) ? { unresolved: true as const } : {}),
      };
    }),
    withoutMetadata: built.withoutMetadata,
  };
  try {
    await replaceOlder(chartKey(source), chart);
  } catch (error) {
    console.warn(
      `Sharing the chart ${sourceKey(source)} failed:`,
      error instanceof Error ? error.message : error,
    );
  }
}
