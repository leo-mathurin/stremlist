import { sourceName } from "./history/options";
import { WatchStatusContext } from "./WatchStatusContext";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { memo, use, useEffect, useId, useRef, useState } from "react";
import {
  Clapperboard,
  ChevronDown,
  CircleCheck,
  EyeOff,
  Info,
  ExternalLink,
  Loader2,
  RotateCw,
  Sparkles,
} from "lucide-react";
import { CATALOG_TITLES_PAGE_SIZE } from "@stremlist/shared/catalog-preview";
import type {
  CatalogPreview as CatalogPreviewData,
  CatalogPreviewRow,
  PreviewTitle,
  PreviewUnresolvedEntry,
} from "@stremlist/shared/catalog-preview";
import {
  CATALOG_PRESETS,
  countCatalogFilters,
} from "@stremlist/shared/catalog-settings";
import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import { DISPLAY_MODE_OPTIONS } from "@stremlist/shared/constants";
import type { DisplayMode, TitleType } from "@stremlist/shared/constants";
import { isMergedList, listSources } from "@stremlist/shared/list-merge";
import { joinProviderLabels } from "@stremlist/shared/providers";
import type { SourceId } from "@stremlist/shared/providers";
import { choosePoster } from "@stremlist/shared/poster";
import type { PosterSource } from "@stremlist/shared/poster";
import {
  sourceProblemCopy,
  storedSourceNoun,
} from "@stremlist/shared/source-problems";
import type { SourceProblemReason } from "@stremlist/shared/source-problems";
import { useCatalogPreview } from "@/hooks/useCatalogPreview";
import type { PreviewSubject } from "@/hooks/useCatalogPreview";
import { useCatalogTitles } from "@/hooks/useCatalogTitles";
import { useNow } from "@/hooks/useNow";
import { previewQueueMessage, queueProgress } from "@/lib/provider-queue";
import type { QueueWait } from "@/lib/provider-queue";
import { cn } from "@/lib/utils";

const UNRESOLVED_COLLAPSED = 5;
const DIALOG_CHUNK = 60;

const TYPE_LABELS = {
  mixed: "Movies & TV shows",
  movie: "Movies",
  series: "TV shows",
} as const;
const TYPE_NOUNS = {
  mixed: { one: "title", other: "titles" },
  movie: { one: "movie", other: "movies" },
  series: { one: "TV show", other: "TV shows" },
} as const;
const OTHER_TYPE = { movie: "series", series: "movie" } as const;

function count(value: number, one: string, other: string) {
  return `${value.toLocaleString("en")} ${value === 1 ? one : other}`;
}

function showOnlyLabel(type: TitleType) {
  const option = DISPLAY_MODE_OPTIONS.find((entry) => entry.value === type);
  if (!option) throw new Error(`No Show option for ${type}.`);
  return option.label;
}

function catalogLabel(row: CatalogPreviewRow) {
  const preset = CATALOG_PRESETS.find((entry) => entry.id === row.preset);
  return preset
    ? `${TYPE_LABELS[row.type]} · ${preset.label}`
    : TYPE_LABELS[row.type];
}

function subjectCatalog(subject: PreviewSubject) {
  return subject.kind === "list"
    ? {
        displayMode: subject.list.displayMode,
        settings: subject.list.catalogSettings,
      }
    : {
        displayMode: subject.settings.displayMode,
        settings: subject.settings.catalogSettings ?? {},
      };
}

/**
 * What a List, or "New titles", adds to Stremio, before it is saved: the
 * first Titles of each Catalog, and the Unresolved entries that Stremio
 * will not show.
 */
export default function CatalogPreview({
  subject,
  title,
  accountKey,
  rpdbApiKey,
  posterSource,
  open,
  refreshRevision = 0,
}: {
  subject: PreviewSubject;
  /** The title of the row, for the "Show all" dialog. */
  title: string;
  /** Null for a new setup that is not saved yet. */
  accountKey: string | null;
  rpdbApiKey: string;
  posterSource: PosterSource;
  /** The panel is visible: only then the preview is read. */
  open: boolean;
  /** Increments after a manual refresh so an open preview reloads. */
  refreshRevision?: number;
}) {
  const { linked } = use(WatchStatusContext);
  const unsavedNewTitles = subject.kind === "new-titles" && !accountKey;
  const { state, retry } = useCatalogPreview({
    subject,
    accountKey,
    posterSource,
    enabled: open && !unsavedNewTitles,
    stremioLinked: linked,
    refreshRevision,
    firstTitles: posterSource === "imdb",
  });
  const [allTitlesOf, setAllTitlesOf] = useState<CatalogPreviewRow | null>(
    null,
  );
  const { displayMode, settings } = subjectCatalog(subject);
  const partial = state.status === "ready" && state.partial === true;
  const watched =
    state.status === "ready" && settings.hideWatched
      ? state.preview.watched
      : undefined;
  const watchSummary = watched && (
    <WatchSummary watched={watched} retry={retry} />
  );

  return (
    <div className="space-y-4 border-t border-black/5 px-4 pt-4 pb-4 sm:px-5">
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-bold">Preview</p>
          <p className="text-xs text-pretty text-black/50">
            The first titles of each catalog, in the order Stremio shows them.
          </p>
        </div>
        <p
          aria-live="polite"
          className="flex shrink-0 items-center gap-1.5 text-xs text-black/45 tabular-nums"
        >
          {state.status === "ready" && (state.updating || partial) && (
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          )}
          {partial && <span>Loading the rest</span>}
          {state.status === "ready" && !partial && (
            <span>
              {!!state.preview.watched?.count &&
                state.preview.catalogs.reduce(
                  (sum, row) => sum + (row.preset ? 0 : row.total),
                  0,
                ) + " of "}
              {count(state.preview.titleCount, "title", "titles")}
            </span>
          )}
        </p>
      </div>

      {unsavedNewTitles ? (
        <NewTitlesEmpty>
          Stremlist starts to look for new titles after you save. Titles already
          in your lists then do not count as new.
        </NewTitlesEmpty>
      ) : state.status === "loading" ? (
        <PreviewLoading subject={subject} />
      ) : state.status === "queued" ? (
        <PreviewQueued wait={state.wait} />
      ) : state.status === "problem" ? (
        <PreviewMessage
          tone={isTemporaryProblem(state.reason) ? "error" : "info"}
          onRetry={isTemporaryProblem(state.reason) ? retry : undefined}
        >
          {state.source
            ? problemMessage(state.source, state.reason)
            : subject.kind === "list"
              ? problemMessage(subject.list, state.reason)
              : "Could not read the new titles right now. Please try again later."}
        </PreviewMessage>
      ) : state.status === "error" ? (
        <PreviewMessage tone="error" onRetry={retry}>
          Could not load the preview. Check your connection and try again.
        </PreviewMessage>
      ) : (
        <div
          className={cn(
            "space-y-4 transition-opacity duration-150 ease-out",
            state.updating && "opacity-60",
          )}
        >
          {!watched?.count && watchSummary}
          <PreviewBody
            preview={state.preview}
            newTitles={subject.kind === "new-titles"}
            displayMode={displayMode}
            settings={settings}
            rpdbApiKey={rpdbApiKey}
            posterSource={posterSource}
            onShowAll={state.updating || partial ? null : setAllTitlesOf}
            partial={partial}
          />
          {!!watched?.count && watchSummary}
        </div>
      )}

      {allTitlesOf && (
        <CatalogTitlesDialog
          subject={subject}
          title={title}
          accountKey={accountKey}
          row={allTitlesOf}
          rpdbApiKey={rpdbApiKey}
          posterSource={posterSource}
          onClose={() => setAllTitlesOf(null)}
        />
      )}
    </div>
  );
}

function isTemporaryProblem(reason: SourceProblemReason) {
  return reason === "unavailable" || reason === "plex_server_unreachable";
}

function problemMessage(source: SourceId, reason: SourceProblemReason) {
  const { title, fix } = sourceProblemCopy(
    source.provider,
    reason,
    storedSourceNoun(source.provider, source.sourceRef),
    source.sourceRef,
  );
  return `${title}. ${fix}`;
}

function loadingMessage(subject: PreviewSubject) {
  if (subject.kind === "new-titles") {
    return "Reading the titles that Stremlist detected in your lists.";
  }
  const { list } = subject;
  const on = joinProviderLabels([
    ...new Set(listSources(list).map((source) => source.provider)),
  ]);
  return isMergedList(list)
    ? `Reading the merged lists on ${on}. Big lists can take a few seconds.`
    : `Reading the list on ${on}. A big list can take a few seconds.`;
}

function PreviewLoading({ subject }: { subject: PreviewSubject }) {
  return (
    <div className="space-y-2" role="status">
      <p className="flex items-center gap-2 text-xs text-black/50">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        {loadingMessage(subject)}
      </p>
      <PosterPlaceholders />
    </div>
  );
}

function PosterPlaceholders() {
  return (
    <div className="flex gap-3 overflow-hidden" aria-hidden="true">
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="w-[4.5rem] shrink-0 sm:w-20">
          <Skeleton shape="poster" className="aspect-[2/3]" />
          <Skeleton shape="text" className="mt-1.5 h-2.5 w-4/5" />
        </div>
      ))}
    </div>
  );
}

function PreviewQueued({ wait }: { wait: QueueWait }) {
  const now = useNow();
  const progress = Math.round(queueProgress(wait, now) * 100);
  return (
    <div className="space-y-2" role="status">
      <p className="text-xs text-pretty text-black/50 tabular-nums">
        {previewQueueMessage(wait, now)}
      </p>
      <div
        role="progressbar"
        aria-label="Place in the queue"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress}
        className="h-1.5 overflow-hidden rounded-full bg-black/5"
      >
        <div
          className="h-full origin-left scale-x-(--progress) rounded-full bg-brand transition-transform duration-1000 ease-linear motion-reduce:transition-none"
          style={{ "--progress": progress / 100 }}
        />
      </div>
      <PosterPlaceholders />
    </div>
  );
}

function PreviewMessage({
  tone,
  onRetry,
  children,
}: {
  tone: "info" | "error";
  onRetry?: () => void;
  children: string;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl px-4 py-2.5 text-sm ring-1",
        tone === "error"
          ? "bg-danger-50 text-danger-700 ring-danger-200"
          : "bg-black/[0.03] text-black/70 ring-black/5",
      )}
    >
      <p className="min-w-0 flex-1 text-pretty">{children}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white px-3 text-xs font-semibold ring-1 ring-black/10 transition-[background-color,scale] duration-150 ease-out hover:bg-cloud active:scale-[0.96]"
        >
          <RotateCw className="size-3.5" aria-hidden="true" />
          Try again
        </button>
      )}
    </div>
  );
}

function NewTitlesEmpty({ children }: { children: string }) {
  return (
    <div
      role="status"
      className="flex flex-col items-center gap-1 rounded-2xl border-2 border-dashed border-black/10 px-4 py-6 text-center"
    >
      <span className="mb-1 inline-flex size-9 items-center justify-center rounded-full bg-brand/20">
        <Sparkles className="size-4 text-black/60" aria-hidden="true" />
      </span>
      <p className="text-sm font-bold">No new titles yet</p>
      <p className="max-w-sm text-sm text-pretty text-black/55">{children}</p>
    </div>
  );
}

function PreviewBody({
  preview,
  newTitles,
  displayMode,
  settings,
  rpdbApiKey,
  posterSource,
  onShowAll,
  partial,
}: {
  preview: CatalogPreviewData;
  newTitles: boolean;
  displayMode: DisplayMode;
  settings: CatalogSettings;
  rpdbApiKey: string;
  posterSource: PosterSource;
  onShowAll: ((row: CatalogPreviewRow) => void) | null;
  partial: boolean;
}) {
  const shownType =
    displayMode === "split" || displayMode === "mixed" ? null : displayMode;
  const hiddenType = shownType && OTHER_TYPE[shownType];
  const hiddenCount = hiddenType ? preview.typeCounts[hiddenType] : 0;
  const filtered = countCatalogFilters(settings) > 0 || !!settings.hideWatched;

  const caughtUp =
    !!preview.watched?.count &&
    preview.catalogs.every((row) => row.total === 0);
  if (
    newTitles &&
    preview.typeCounts.movie + preview.typeCounts.series === 0 &&
    preview.unresolved.count === 0
  ) {
    return (
      <NewTitlesEmpty>
        When a title appears in one of your other lists, Stremlist adds it here.
        Titles that were there when Stremlist first read a list do not count.
      </NewTitlesEmpty>
    );
  }

  return (
    <>
      {caughtUp ? (
        <div
          className="flex flex-col items-center gap-1 py-5 text-center"
          role="status"
        >
          <CircleCheck
            className="mb-1 size-6 text-success-600"
            aria-hidden="true"
          />
          <p className="text-sm font-semibold">You’re all caught up</p>
          <p className="text-xs text-black/60">
            Choose Show all to see watched titles again.
          </p>
        </div>
      ) : (
        preview.catalogs.map((row) => (
          <CatalogRow
            key={`${row.type}:${row.preset ?? "main"}`}
            row={row}
            newTitles={newTitles}
            typeCounts={preview.typeCounts}
            filtered={filtered}
            rpdbApiKey={rpdbApiKey}
            posterSource={posterSource}
            onShowAll={onShowAll && (() => onShowAll(row))}
            partial={partial}
          />
        ))
      )}

      {shownType &&
        hiddenType &&
        hiddenCount > 0 &&
        preview.typeCounts[shownType] > 0 && (
          <p className="text-xs text-pretty text-black/55">
            {count(
              hiddenCount,
              TYPE_NOUNS[hiddenType].one,
              TYPE_NOUNS[hiddenType].other,
            )}{" "}
            {newTitles ? "detected" : "of this list"}{" "}
            {hiddenCount === 1 ? "does" : "do"} not show, because Show is set to{" "}
            {showOnlyLabel(shownType)}.
          </p>
        )}

      {preview.sourceProblems?.map((problem) => (
        <PreviewMessage
          key={`${problem.provider}:${problem.sourceRef}`}
          tone={isTemporaryProblem(problem.reason) ? "error" : "info"}
        >
          {`${problemMessage(problem, problem.reason)} Its titles are not in this catalog.`}
        </PreviewMessage>
      ))}

      {preview.unresolved.count > 0 && (
        <UnresolvedEntries unresolved={preview.unresolved} />
      )}

      {preview.withoutDetails > 0 && (
        <p className="text-xs text-pretty text-black/55">
          {count(preview.withoutDetails, "title has", "titles have")} no details
          yet, so Stremio does not show{" "}
          {preview.withoutDetails === 1 ? "it" : "them"}. Stremlist tries again
          on the next refresh.
        </p>
      )}
    </>
  );
}

function CatalogRow({
  row,
  newTitles,
  typeCounts,
  filtered,
  rpdbApiKey,
  posterSource,
  onShowAll,
  partial,
}: {
  row: CatalogPreviewRow;
  newTitles: boolean;
  typeCounts: CatalogPreviewData["typeCounts"];
  filtered: boolean;
  rpdbApiKey: string;
  posterSource: PosterSource;
  onShowAll: (() => void) | null;
  partial: boolean;
}) {
  const headingId = useId();
  const more = row.total - row.titles.length;
  const nouns = TYPE_NOUNS[row.type];
  const visible =
    row.typeCounts ??
    (row.total === typeCounts.movie + typeCounts.series ? typeCounts : null);

  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <h4
        id={headingId}
        className="flex flex-wrap items-baseline gap-x-2 text-xs font-semibold text-black/60 tabular-nums"
      >
        {row.type === "mixed" && visible && !partial ? (
          <>
            {row.preset && (
              <span>
                {
                  CATALOG_PRESETS.find((entry) => entry.id === row.preset)
                    ?.label
                }
              </span>
            )}
            <span>
              {count(visible.movie, "movie", "movies")} ·{" "}
              {count(visible.series, "TV show", "TV shows")}
            </span>
          </>
        ) : (
          <>
            {catalogLabel(row)}
            {!partial && (
              <span className="font-normal text-black/45">
                {count(row.total, "title", "titles")}
              </span>
            )}
          </>
        )}
      </h4>
      {row.titles.length === 0 && partial ? (
        <PosterPlaceholders />
      ) : row.titles.length === 0 ? (
        <p className="rounded-2xl border-2 border-dashed border-black/10 px-4 py-3 text-sm text-pretty text-black/55">
          {row.type === "mixed"
            ? filtered
              ? "No titles match the filters."
              : "This catalog has no titles yet."
            : newTitles
              ? typeCounts[row.type] === 0
                ? `No new ${nouns.other} detected yet, so this catalog stays empty in Stremio for now.`
                : filtered
                  ? `No new ${nouns.one} matches the filters, so this catalog stays empty in Stremio.`
                  : "This catalog stays empty in Stremio."
              : typeCounts[row.type] === 0
                ? `This list has no ${nouns.other}, so this catalog stays empty in Stremio.${
                    typeCounts[OTHER_TYPE[row.type]] > 0
                      ? ` Set Show to ${showOnlyLabel(OTHER_TYPE[row.type])} in Settings to remove it.`
                      : ""
                  }`
                : filtered
                  ? `No ${nouns.one} of this list matches its filters, so this catalog stays empty in Stremio.`
                  : "This catalog stays empty in Stremio."}
        </p>
      ) : (
        <ul
          key={row.titles.map((title) => title.id).join(",")}
          className="-mx-4 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 pb-1 sm:-mx-5 sm:scroll-px-5 sm:px-5"
        >
          {row.titles.map((title) => {
            const candidates = posterCandidates(title, {
              posterSource,
              rpdbApiKey,
            });
            return (
              <li key={title.id} className="snap-start">
                <PosterTile
                  mixed={row.type === "mixed"}
                  key={candidates.join(" ")}
                  title={title}
                  posters={candidates}
                />
              </li>
            );
          })}
          {more > 0 && (
            <li className="snap-start">
              <button
                type="button"
                onClick={onShowAll ?? undefined}
                disabled={!onShowAll}
                aria-haspopup="dialog"
                aria-label={`Show all ${count(row.total, nouns.one, nouns.other)} of this catalog`}
                className="flex aspect-[2/3] w-[4.5rem] shrink-0 flex-col items-center justify-center rounded-xl bg-black/5 text-center outline-none ring-brand/60 transition-[background-color,scale] duration-150 ease-out focus-visible:ring-2 enabled:cursor-pointer enabled:hover:bg-black/10 enabled:active:scale-[0.96] sm:w-20"
              >
                <span className="text-sm font-bold tabular-nums">
                  +{more.toLocaleString("en")}
                </span>
                <span className="text-2xs text-black/50">more</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function posterCandidates(
  title: PreviewTitle,
  {
    posterSource,
    rpdbApiKey,
  }: { posterSource: PosterSource; rpdbApiKey: string },
) {
  const posters = {
    imdb: title.poster,
    tmdb: title.tmdbPoster,
    tvdb: title.tvdbPoster,
  };
  return [
    ...new Set([
      choosePoster(title.id, posters, { posterSource, rpdbApiKey }),
      choosePoster(title.id, posters, { posterSource }),
      title.poster,
    ]),
  ].filter((poster): poster is string => poster !== null);
}

function PosterTile({
  title,
  posters,
  mixed = false,
  fill = false,
}: {
  title: PreviewTitle;
  posters: string[];
  mixed?: boolean;
  fill?: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const poster = posters.at(attempt) ?? null;
  const [loaded, setLoaded] = useState(false);
  const label = title.releaseInfo
    ? `${title.name} (${title.releaseInfo})`
    : title.name;

  return (
    <a
      href={`https://www.imdb.com/title/${title.id}/`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${label}, on IMDb`}
      title={label}
      className={cn(
        "group block shrink-0 rounded-xl outline-none",
        fill ? "w-full" : "w-[4.5rem] sm:w-20",
      )}
    >
      <div className="relative aspect-[2/3] overflow-hidden rounded-xl bg-black/5 ring-brand/60 transition-shadow duration-150 group-focus-visible:ring-2">
        {poster ? (
          <img
            key={poster}
            src={poster}
            alt=""
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => {
              setLoaded(false);
              setAttempt((current) => current + 1);
            }}
            className={cn(
              "size-full object-cover transition-opacity duration-200 ease-out",
              loaded ? "opacity-100" : "opacity-0",
            )}
          />
        ) : (
          <span className="flex size-full items-center justify-center text-black/25">
            <Clapperboard className="size-5" aria-hidden="true" />
          </span>
        )}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-xl outline outline-1 -outline-offset-1 outline-black/10"
        />
      </div>
      <p className="mt-1.5 line-clamp-2 text-2xs leading-tight font-semibold">
        {title.name}
      </p>
      {(mixed || title.releaseInfo) && (
        <p className="text-2xs leading-tight text-black/45 tabular-nums">
          {mixed && (title.type === "movie" ? "Movie" : "TV show")}
          {mixed && title.releaseInfo && " · "}
          {title.releaseInfo}
        </p>
      )}
    </a>
  );
}

function CatalogTitlesDialog({
  onClose,
  ...props
}: Parameters<typeof CatalogTitlesContent>[0] & { onClose: () => void }) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        size="catalog"
        flush
        onOpenAutoFocus={() => {
          opener.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          opener.current?.focus();
        }}
      >
        <CatalogTitlesContent {...props} />
      </DialogContent>
    </Dialog>
  );
}

function CatalogTitlesContent({
  subject,
  title,
  accountKey,
  row,
  rpdbApiKey,
  posterSource,
}: {
  subject: PreviewSubject;
  title: string;
  accountKey: string | null;
  row: CatalogPreviewRow;
  rpdbApiKey: string;
  posterSource: PosterSource;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const { titles, total, status, hasMore, loadMore } = useCatalogTitles({
    subject,
    accountKey,
    posterSource,
    row,
  });

  const placeholders =
    status === "loading"
      ? Math.max(0, Math.min(CATALOG_TITLES_PAGE_SIZE, total - titles.length))
      : 0;
  const shown = titles.length + placeholders;

  useEffect(() => {
    const target = sentinel.current;
    if (!target || !hasMore || status !== "idle") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { root: scroller.current, rootMargin: "0px 0px 600px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, status, loadMore]);

  return (
    <>
      <div className="flex items-start justify-between gap-3 border-b border-black/5 py-3 pr-12 pl-4 sm:pr-12 sm:pl-5">
        <div className="min-w-0">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {catalogLabel(row)} · {count(total, "title", "titles")}
          </DialogDescription>
        </div>
      </div>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5"
      >
        <div className="flex flex-col gap-4">
          {Array.from(
            { length: Math.ceil(shown / DIALOG_CHUNK) },
            (_, chunk) => (
              <ul
                key={chunk}
                className="-m-0.5 grid grid-cols-[repeat(auto-fill,minmax(5.25rem,1fr))] gap-x-3 gap-y-4 [contain-intrinsic-block-size:auto_130rem] p-0.5 [content-visibility:auto] sm:grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))]"
              >
                {titles
                  .slice(chunk * DIALOG_CHUNK, (chunk + 1) * DIALOG_CHUNK)
                  .map((title) => (
                    <DialogTile
                      mixed={row.type === "mixed"}
                      key={title.id}
                      title={title}
                      posterSource={posterSource}
                      rpdbApiKey={rpdbApiKey}
                    />
                  ))}
                {Array.from(
                  {
                    length: Math.max(
                      0,
                      Math.min(shown, (chunk + 1) * DIALOG_CHUNK) -
                        Math.max(titles.length, chunk * DIALOG_CHUNK),
                    ),
                  },
                  (_, index) => (
                    <DialogTilePlaceholder key={`placeholder-${index}`} />
                  ),
                )}
              </ul>
            ),
          )}
        </div>
        <div ref={sentinel} aria-live="polite" className="pt-4">
          {status === "loading" && (
            <p role="status" className="sr-only">
              Loading more titles
            </p>
          )}
          {status === "error" && (
            <PreviewMessage tone="error" onRetry={loadMore}>
              Could not load more titles. Check your connection and try again.
            </PreviewMessage>
          )}
        </div>
      </div>
    </>
  );
}

const DialogTile = memo(function DialogTile({
  title,
  mixed,
  posterSource,
  rpdbApiKey,
}: {
  title: PreviewTitle;
  mixed: boolean;
  posterSource: PosterSource;
  rpdbApiKey: string;
}) {
  const candidates = posterCandidates(title, { posterSource, rpdbApiKey });
  return (
    <li>
      <PosterTile
        mixed={mixed}
        key={candidates.join(" ")}
        title={title}
        posters={candidates}
        fill
      />
    </li>
  );
});

function DialogTilePlaceholder() {
  return (
    <li aria-hidden="true">
      <div className="aspect-[2/3] animate-pulse rounded-xl bg-black/5 motion-reduce:animate-none" />
      <div className="mt-1.5 h-2.5 w-4/5 animate-pulse rounded bg-black/5 motion-reduce:animate-none" />
    </li>
  );
}

function UnresolvedEntries({
  unresolved,
}: {
  unresolved: CatalogPreviewData["unresolved"];
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();

  const shown = expanded
    ? unresolved.entries
    : unresolved.entries.slice(0, UNRESOLVED_COLLAPSED);
  const notListed = unresolved.count - unresolved.entries.length;

  return (
    <section className="space-y-2 rounded-2xl bg-warning-50 px-4 py-3 ring-1 ring-warning-200">
      <div>
        <h4 className="flex items-baseline gap-2 text-sm font-bold text-warning-950">
          Titles not found
          <span className="text-xs font-semibold text-warning-900/70 tabular-nums">
            {unresolved.count.toLocaleString("en")}
          </span>
        </h4>
        <p className="mt-0.5 text-xs text-pretty text-warning-900/80">
          Stremlist could not match{" "}
          {unresolved.count === 1 ? "this title" : "these titles"} with IMDb
          yet, so Stremio does not show {unresolved.count === 1 ? "it" : "them"}
          . Stremlist tries again at each refresh.
          {unresolved.notCheckedYet > 0 &&
            ` ${count(unresolved.notCheckedYet, "title is", "titles are")} not checked yet.`}
        </p>
      </div>
      <ul id={listId} className="divide-y divide-warning-200/70">
        {shown.map((entry, index) => (
          <UnresolvedRow key={index} entry={entry} />
        ))}
      </ul>
      {unresolved.entries.length > UNRESOLVED_COLLAPSED && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <Button
            type="button"
            variant="link-warning"
            size="inline-xs"
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded
              ? "Show fewer"
              : `Show all ${unresolved.entries.length.toLocaleString("en")}`}
          </Button>
          {expanded && notListed > 0 && (
            <span className="text-warning-900/70 tabular-nums">
              and {notListed.toLocaleString("en")} more
            </span>
          )}
        </div>
      )}
    </section>
  );
}

function UnresolvedRow({ entry }: { entry: PreviewUnresolvedEntry }) {
  const name = entry.title ?? "Title without a name";
  const details = [
    entry.year,
    entry.type ? (entry.type === "movie" ? "Movie" : "TV show") : null,
  ].filter((value) => value !== null);

  return (
    <li className="flex items-baseline gap-2 py-1.5 text-sm text-warning-950">
      <span className="min-w-0 flex-1 break-words text-pretty">{name}</span>
      {details.length > 0 && (
        <span className="shrink-0 text-xs text-warning-900/70 tabular-nums">
          {details.join(" · ")}
        </span>
      )}
      {entry.url && (
        <a
          href={entry.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${name}`}
          className="-m-1 shrink-0 self-center rounded p-1 text-warning-900/60 transition-colors hover:text-warning-950"
        >
          <ExternalLink className="size-3.5" />
        </a>
      )}
    </li>
  );
}

function WatchedPoster({ title }: { title: PreviewTitle }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="flex aspect-[2/3] h-full shrink-0 items-center justify-center overflow-hidden rounded-sm bg-cloud ring-1 ring-black/10 ring-inset">
      {title.poster && !failed ? (
        <img
          src={title.poster}
          alt=""
          className="size-full object-cover"
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <Clapperboard className="size-3.5 text-black/40" aria-hidden="true" />
      )}
    </span>
  );
}

function WatchSummary({
  watched,
  retry,
}: {
  watched: NonNullable<CatalogPreviewData["watched"]>;
  retry: () => void;
}) {
  const [instant, setInstant] = useState(false);
  const { status, examples, missingSources } = watched;
  const missing = missingSources?.map(sourceName).join(", ");
  if (missing && status !== "partial") {
    return (
      <PreviewMessage
        tone="info"
        onRetry={retry}
      >{`Could not read ${missing}. Watched titles are visible for now.`}</PreviewMessage>
    );
  }
  if (status === "unlinked" || status === "unavailable") {
    return (
      <PreviewMessage
        tone="info"
        onRetry={status === "unavailable" ? retry : undefined}
      >
        {status === "unlinked"
          ? "Watched titles are visible until you reconnect Stremio."
          : "Stremio is unavailable. Watched titles are visible for now."}
      </PreviewMessage>
    );
  }
  return (
    <div className="space-y-2">
      {watched.count > 0 ? (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              onClick={(event) => setInstant(event.detail === 0)}
              className="group -mx-1.5 -my-1.5 flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-black/55 outline-none hover:text-ink focus-visible:text-ink focus-visible:ring-2 focus-visible:ring-brand pointer-coarse:min-h-10"
            >
              <EyeOff className="size-3.5" aria-hidden="true" />
              {count(watched.count, "watched title", "watched titles")} hidden
              <ChevronDown
                className={cn(
                  "size-3.5 group-aria-expanded:rotate-180",
                  !instant &&
                    "motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-in-out-quart",
                )}
                aria-hidden="true"
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent motion={instant ? "instant" : "compact"}>
            <div className="pt-3">
              <ul className="grid max-h-[28rem] gap-x-4 gap-y-3 overflow-y-auto pr-1 sm:max-h-72 sm:grid-cols-2">
                {examples.map((title) => (
                  <li
                    key={title.id}
                    className="flex min-w-0 items-center gap-2.5"
                  >
                    <span className="h-12 shrink-0">
                      <WatchedPoster title={title} />
                    </span>
                    <div className="min-w-0">
                      <p
                        className="line-clamp-2 text-xs leading-snug font-semibold text-ink"
                        title={title.name}
                      >
                        {title.name}
                      </p>
                      <p className="mt-0.5 text-2xs text-black/55 tabular-nums">
                        {title.type === "movie" ? "Movie" : "TV show"}
                        {title.releaseInfo && " · " + title.releaseInfo}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
              {watched.count > examples.length && (
                <p className="mt-3 text-center text-xs text-black/55">
                  Showing {examples.length} of{" "}
                  {watched.count.toLocaleString("en")} hidden titles
                </p>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        status === "ok" && (
          <p className="flex items-center gap-1.5 text-xs text-black/60">
            <EyeOff className="size-3.5" aria-hidden="true" />
            No watched titles to hide.
          </p>
        )
      )}
      {status === "partial" && (
        <p className="flex items-start gap-1.5 text-xs text-black/65">
          <Info className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          {missing
            ? `Could not read ${missing}. Using the other selected histories.`
            : "Some titles could not be checked. They stay visible."}
          {missing && (
            <button
              type="button"
              className="shrink-0 font-semibold underline"
              onClick={retry}
            >
              Try again
            </button>
          )}
        </p>
      )}
    </div>
  );
}
