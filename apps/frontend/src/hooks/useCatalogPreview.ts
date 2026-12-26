import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import type { InferRequestType } from "hono/client";
import type {
  CatalogPreview,
  CatalogPreviewResponse,
  FirstTitlesPreview,
} from "@stremlist/shared/catalog-preview";
import {
  isLocalizedLanguage,
  type MetadataLanguage,
} from "@stremlist/shared/metadata-language";
import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import { listSourcesKey } from "@stremlist/shared/list-merge";
import { posterLookup } from "@stremlist/shared/poster";
import type { PosterSource } from "@stremlist/shared/poster";
import type { SourceId } from "@stremlist/shared/providers";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import type {
  ConnectionSummary,
  NewTitlesSettings,
} from "@stremlist/shared/stremio.types";
import { api } from "@/lib/api";
import { previewConnectionKey } from "@/lib/connections";
import { newTitlesSort } from "@/lib/new-titles";
import type { ListFormRow } from "@/lib/list-form";
import { queueWait, retryDelay } from "@/lib/provider-queue";
import type { QueueWait } from "@/lib/provider-queue";

/**
 * The Account's Connections, for the parts of the configure page that read
 * through them, such as the Catalog preview. None outside the page.
 */
export const ConnectionsContext = createContext<ConnectionSummary[]>([]);

type PreviewBody = InferRequestType<typeof api.lists.preview.$post>["json"];

/**
 * What a preview shows: one List of the rows, or the built-in "New titles"
 * catalog, which reads the Titles detected in the other Lists.
 */
export type PreviewSubject =
  | { kind: "list"; list: ListFormRow; metadataLanguage?: MetadataLanguage }
  | { kind: "new-titles"; settings: NewTitlesSettings; sources: SourceId[] };

type CatalogPreviewState =
  | { status: "loading" }
  | { status: "queued"; wait: QueueWait }
  | {
      status: "ready";
      preview: CatalogPreview;
      updating: boolean;
      partial?: true;
    }
  | {
      status: "problem";
      reason: SourceProblemReason;
      source?: SourceId;
    }
  | { status: "error" };

const QUICK_CHANGES_MS = 300;

function withoutDiscoverOnly(settings: CatalogSettings = {}) {
  const { discoverOnly: _discoverOnly, ...rest } = settings;
  return rest;
}

export function previewBody(
  subject: PreviewSubject,
  accountKey: string | null,
  posterSource: PosterSource,
) {
  if (subject.kind === "new-titles") {
    const { sortOption, displayMode, catalogSettings } = subject.settings;
    return {
      kind: "new-titles",
      accountKey: accountKey ?? undefined,
      posterLookup: posterLookup(posterSource),
      sortOption: newTitlesSort(sortOption),
      displayMode,
      catalogSettings: withoutDiscoverOnly(catalogSettings),
      sources: subject.sources,
    } satisfies PreviewBody;
  }
  const { list } = subject;
  return {
    accountKey: accountKey ?? undefined,
    posterLookup: posterLookup(posterSource),
    metadataLanguage:
      subject.metadataLanguage && isLocalizedLanguage(subject.metadataLanguage)
        ? subject.metadataLanguage
        : undefined,
    provider: list.provider,
    sourceRef: list.sourceRef,
    mergedSources:
      list.mergedSources.length > 0
        ? list.mergedSources.map(({ provider, sourceRef }) => ({
            provider,
            sourceRef,
          }))
        : undefined,
    sortOption: list.sortOption,
    displayMode: list.displayMode,
    catalogSettings: withoutDiscoverOnly(list.catalogSettings),
  } satisfies PreviewBody;
}

function firstTitlesOnly({ catalogs }: FirstTitlesPreview) {
  const rows = catalogs.map((row) => ({ ...row, total: row.titles.length }));
  const typeCounts = { movie: 0, series: 0 };
  for (const row of rows)
    for (const title of row.titles) typeCounts[title.type] += 1;
  return {
    ok: true,
    titleCount: typeCounts.movie + typeCounts.series,
    typeCounts,
    catalogs: rows,
    unresolved: { count: 0, notCheckedYet: 0, entries: [] },
    withoutDetails: 0,
  } satisfies CatalogPreview;
}

type PreviewLine = CatalogPreviewResponse | FirstTitlesPreview;

function isPreviewLine(value: unknown): value is PreviewLine {
  return (
    typeof value === "object" &&
    value !== null &&
    ("ok" in value || "partial" in value)
  );
}

async function readPreview(
  res: Response,
  onFirst: (first: FirstTitlesPreview) => void,
) {
  if (!res.body) throw new Error("preview has no body");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const answers: CatalogPreviewResponse[] = [];
  const take = (line: string) => {
    if (!line.trim()) return;
    const value: unknown = JSON.parse(line);
    if (!isPreviewLine(value)) throw new Error("unknown preview answer");
    if ("partial" in value) onFirst(value);
    else answers.push(value);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (text + value).split("\n");
    text = lines.pop() ?? "";
    lines.forEach(take);
  }
  take(text);
  const answer = answers.at(-1);
  if (!answer) throw new Error("preview ended early");
  return answer;
}

function subjectSource(subject: PreviewSubject) {
  return subject.kind === "list" ? listSourcesKey(subject.list) : "new-titles";
}

/**
 * The preview of a List, or of "New titles", while `enabled`. A change of sort
 * or filters keeps the current preview on screen (marked `updating`) until the
 * new one comes. It asks at once, because every setting is one click; only
 * changes that quickly follow another one wait for the last of them. A change
 * of Source lists starts again from the loading state. A change of the
 * Account's Connection to a Provider of the List (see `previewConnectionKey`)
 * reads the preview again. So does a poster source that the backend has to
 * look up.
 */
export function useCatalogPreview({
  subject,
  accountKey,
  posterSource,
  enabled,
  stremioLinked,
  refreshRevision = 0,
  firstTitles,
}: {
  subject: PreviewSubject;
  accountKey: string | null;
  posterSource: PosterSource;
  enabled: boolean;
  stremioLinked: boolean;
  refreshRevision?: number;
  /** Show the first Titles before the whole List is read. */
  firstTitles: boolean;
}) {
  const [state, setState] = useState<CatalogPreviewState>({
    status: "loading",
  });
  const [attempt, setAttempt] = useState(0);
  const source = subjectSource(subject);
  const shownSource = useRef<string | null>(null);
  const changedAt = useRef(-Infinity);
  const connections = use(ConnectionsContext);
  const listConnectionKey =
    subject.kind === "list"
      ? previewConnectionKey(subject.list, connections)
      : "";
  const nextBody = previewBody(subject, accountKey, posterSource);
  const histories = nextBody.catalogSettings.hideWatched;
  const connectionKey = Array.isArray(histories)
    ? JSON.stringify([
        listConnectionKey,
        connections.filter((c) => histories.some((id) => id === c.provider)),
      ])
    : listConnectionKey;
  const bodyKey = JSON.stringify({ ...nextBody, metadataLanguage: undefined });
  const requestPreview = useEffectEvent((ticket?: string) =>
    api.lists.preview.$post({
      json: {
        ...nextBody,
        ticket,
        ...(firstTitles && !("kind" in nextBody) ? { firstTitles } : {}),
      },
    }),
  );

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const sameSource = shownSource.current === source;
    const now = performance.now();
    const quick = sameSource && now - changedAt.current < QUICK_CHANGES_MS;
    if (sameSource) changedAt.current = now;
    setState((current) =>
      sameSource && current.status === "ready"
        ? { ...current, updating: true }
        : { status: "loading" },
    );
    let wait: QueueWait | null = null;
    const ask = (ticket?: string) => {
      requestPreview(ticket)
        .then(async (res) => {
          if (!res.ok) throw new Error("preview failed");
          const preview = await readPreview(res, (first) => {
            if (cancelled || sameSource) return;
            setState({
              status: "ready",
              preview: firstTitlesOnly(first),
              updating: false,
              partial: true,
            });
          });
          if (cancelled) return;
          if (!preview.ok && preview.reason === "queued") {
            wait = queueWait(preview, Date.now(), wait);
            setState({ status: "queued", wait });
            timer = setTimeout(
              () => ask(preview.ticket ?? undefined),
              retryDelay(preview.retryMs),
            );
            return;
          }
          shownSource.current = source;
          setState(
            preview.ok
              ? { status: "ready", preview, updating: false }
              : {
                  status: "problem",
                  reason: preview.reason,
                  source: preview.source,
                },
          );
        })
        .catch(() => {
          if (!cancelled) setState({ status: "error" });
        });
    };
    let timer = setTimeout(() => ask(), quick ? QUICK_CHANGES_MS : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    enabled,
    bodyKey,
    source,
    connectionKey,
    attempt,
    stremioLinked,
    refreshRevision,
  ]);

  const retry = () => {
    shownSource.current = null;
    setAttempt((current) => current + 1);
  };

  return { state, retry };
}
