import { useState } from "react";
import { Check, ChevronDown, ExternalLink, Sparkles } from "lucide-react";
import { CHART_REGISTRY } from "@stremlist/shared/imdb-charts";
import { sourceKey } from "@stremlist/shared/list-merge";
import {
  PROVIDER_IDS,
  PROVIDERS,
  PUBLIC_SOURCES,
} from "@stremlist/shared/providers";
import type { ConnectionSource, ProviderId } from "@stremlist/shared/providers";
import { sourcePageUrl } from "@stremlist/shared/source-pages";
import type { ConnectionSummary } from "@stremlist/shared/stremio.types";
import type { ProviderStatus } from "@/hooks/useProviderStatus";
import { PlusIcon } from "@/components/ui/plus-icon";
import { cn } from "@/lib/utils";
import SimklChartPicker from "./SimklChartPicker";
import { ProviderMark } from "./brand";

type Chip = {
  key: string;
  label: string;
  added: boolean;
  onAdd: () => void;
  url?: string;
  hint?: string;
};
type Section = {
  title: string;
  chips: Chip[];
  simklMenu?: boolean;
};
type ProviderEntry = {
  provider: ProviderId;
  summary: string;
  added: number;
  sections: Section[];
};

const IMDB_POPULAR = new Set([
  "imdb:most-popular-movies",
  "imdb:most-popular-tv",
  "imdb:box-office",
  "imdb:coming-soon-movies",
  "imdb:coming-soon-tv",
]);

function isOwnList(ref: string) {
  return /^(me\/(lists|smart-lists|external)\/|users\/|servers\/|lists\/)/.test(
    ref,
  );
}

/**
 * One-click additions, one Provider at a time: the Source lists that a
 * Connection unlocks, the public charts of the Providers, and the built-in
 * IMDb charts. Only one Provider is open, so the many list types stay calm.
 */
export default function QuickAdd({
  connections,
  connectionSources,
  providerStatus,
  usedKeys,
  full,
  onAdd,
  onAddChart,
  newTitles,
}: {
  connections: ConnectionSummary[];
  /** What each Connection unlocks, from the backend. */
  connectionSources: Partial<Record<ProviderId, ConnectionSource[]>>;
  providerStatus: Record<ProviderId, ProviderStatus>;
  /** `provider:sourceRef` of the Lists already added. */
  usedKeys: string[];
  full: boolean;
  onAdd: (provider: ProviderId, source: ConnectionSource) => void;
  onAddChart: (chartId: string) => void;
  /**
   * The built-in "New titles" catalog, offered while it is not among the
   * rows; null when it is.
   */
  newTitles: { onAdd: () => void; disabled: boolean } | null;
}) {
  const isAdded = (provider: ProviderId, sourceRef: string) =>
    usedKeys.includes(sourceKey({ provider, sourceRef }));

  const [picked, setPicked] = useState<ProviderId | null>();
  const addSource = (provider: ProviderId, source: ConnectionSource) => {
    setPicked(provider);
    onAdd(provider, source);
  };
  const entries: ProviderEntry[] = [];
  for (const provider of PROVIDER_IDS) {
    if (provider === "imdb" || !providerStatus[provider].enabled) continue;
    const connection = connections.find((c) => c.provider === provider);
    const mine = (connection && connectionSources[provider]) || [];
    const charts = [
      ...mine.filter((source) => source.kind === "chart"),
      ...(PUBLIC_SOURCES[provider] ?? []).filter((source) => !source.menu),
    ].filter(
      (source, index, all) =>
        all.findIndex((other) => other.ref === source.ref) === index,
    );
    const chip = (source: ConnectionSource) =>
      ({
        key: source.ref,
        label: source.label,
        added: isAdded(provider, source.ref),
        onAdd: () => addSource(provider, source),
        url:
          source.url ??
          sourcePageUrl(provider, source.ref, connection?.username),
      }) satisfies Chip;
    const sections = [
      {
        title: "Follow what you watch",
        chips: mine
          .filter((s) => s.kind !== "chart" && !isOwnList(s.ref))
          .map(chip),
      },
      {
        title: "Your lists",
        chips: mine.filter((s) => isOwnList(s.ref)).map(chip),
      },
      {
        title: "Charts",
        chips: charts.map(chip),
        simklMenu: provider === "simkl",
      },
    ].filter((section) => section.chips.length > 0);
    if (sections.length === 0) continue;
    const count = sections.reduce((sum, s) => sum + s.chips.length, 0);
    const counted = mine.length > 0 ? `${count} lists` : `${count} charts`;
    entries.push({
      provider,
      summary: connection?.username
        ? `@${connection.username}, ${counted}`
        : counted,
      added: sections.flatMap((s) => s.chips).filter((c) => c.added).length,
      sections,
    });
  }

  const imdbChips = CHART_REGISTRY.map((chart) => ({
    popular: IMDB_POPULAR.has(chart.id),
    chip: {
      key: chart.id,
      label: chart.label,
      added: isAdded("imdb", chart.id),
      onAdd: () => {
        setPicked("imdb");
        onAddChart(chart.id);
      },
      url: chart.url,
      hint: chart.description,
    } satisfies Chip,
  }));
  entries.push({
    provider: "imdb",
    summary: `${CHART_REGISTRY.length} charts`,
    added: imdbChips.filter((c) => c.chip.added).length,
    sections: [
      {
        title: "Popular now",
        chips: imdbChips.filter((c) => c.popular).map((c) => c.chip),
      },
      {
        title: "Ratings",
        chips: imdbChips.filter((c) => !c.popular).map((c) => c.chip),
      },
    ],
  });

  const newest = connections
    .filter((c) => entries.some((entry) => entry.provider === c.provider))
    .reduce<ConnectionSummary | undefined>(
      (latest, c) =>
        !latest || c.connectedAt > latest.connectedAt ? c : latest,
      undefined,
    );
  const open =
    picked === undefined ? (newest?.provider ?? entries[0].provider) : picked;

  return (
    <div className="divide-y divide-black/5 rounded-3xl bg-white ring-1 ring-black/5">
      {newTitles && <NewTitlesOffer {...newTitles} />}
      {entries.map((entry) => {
        const isOpen = open === entry.provider;
        const label = PROVIDERS[entry.provider].label;
        const panelId = `quick-add-${entry.provider}`;
        return (
          <div key={entry.provider}>
            <button
              type="button"
              aria-expanded={isOpen}
              aria-controls={panelId}
              data-testid={`quick-add-${entry.provider}`}
              onClick={() => setPicked(isOpen ? null : entry.provider)}
              className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-150 outline-none first:rounded-t-3xl last:rounded-b-3xl hover:bg-black/[0.02] focus-visible:bg-black/[0.03] sm:px-5"
            >
              <ProviderMark provider={entry.provider} className="size-7" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">{label}</span>
                <span className="block truncate text-xs text-black/50 tabular-nums">
                  {entry.summary}
                  {entry.added > 0 ? `, ${entry.added} added` : ""}
                </span>
              </span>
              <ChevronDown
                aria-hidden
                className={cn(
                  "size-4 text-black/40 transition-transform duration-200 ease-out-quint motion-reduce:transition-none",
                  isOpen && "rotate-180",
                )}
              />
            </button>
            <div
              id={panelId}
              inert={!isOpen}
              className={cn(
                "grid transition-[grid-template-rows] ease-out-quint motion-reduce:transition-none",
                isOpen
                  ? "grid-rows-[1fr] duration-250"
                  : "grid-rows-[0fr] duration-200",
              )}
            >
              <div className="overflow-hidden">
                <div
                  className={cn(
                    "space-y-4 px-4 pb-4 sm:px-5 sm:pb-5",
                    isOpen ? "quick-add-reveal" : "quick-add-hide",
                  )}
                >
                  {entry.sections.map((section) => (
                    <div key={section.title}>
                      <p className="mb-2 text-sm font-medium text-black/50">
                        {section.title}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {section.chips.map((chip) => (
                          <SourceChip
                            key={chip.key}
                            chip={chip}
                            full={full}
                            provider={label}
                          />
                        ))}
                      </div>
                      {section.simklMenu && (
                        <SimklChartPicker
                          usedKeys={usedKeys}
                          disabled={full}
                          onAdd={(source) => addSource("simkl", source)}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function NewTitlesOffer({
  onAdd,
  disabled,
}: {
  onAdd: () => void;
  disabled: boolean;
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3 first:rounded-t-3xl sm:px-5">
      <span
        aria-hidden="true"
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-brand/25 text-ink"
      >
        <Sparkles className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">New titles</span>
        <span className="block text-xs text-pretty text-black/50">
          Titles that appear in your other lists, newest first
        </span>
      </span>
      <button
        type="button"
        disabled={disabled}
        onClick={onAdd}
        data-testid="quick-add-new-titles"
        aria-label="Add New titles"
        className="relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-black/5 px-3 after:absolute after:-inset-1 after:content-[''] text-xs font-semibold transition-[background-color,scale] duration-150 ease-out outline-none enabled:hover:bg-black/10 enabled:active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-brand/60 disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:active:scale-100"
      >
        <PlusIcon className="size-3.5" />
        Add
      </button>
    </div>
  );
}

function SourceChip({
  chip: { label, added, onAdd, url, hint },
  full,
  provider,
}: {
  chip: Chip;
  full: boolean;
  provider: string;
}) {
  return (
    <span
      title={hint}
      className={cn(
        "inline-flex h-8 items-stretch overflow-hidden rounded-full text-xs font-semibold",
        added ? "bg-brand/20 text-black/70" : "bg-black/5",
      )}
    >
      <button
        type="button"
        disabled={added || full}
        onClick={onAdd}
        className={cn(
          "inline-flex items-center gap-1.5 pl-3 transition-[background-color,scale] duration-150 active:scale-[0.96] disabled:cursor-not-allowed",
          url ? "pr-2" : "pr-3",
          !added && "hover:bg-black/5 disabled:opacity-40",
        )}
      >
        {added ? (
          <Check aria-hidden className="size-3.5" />
        ) : (
          <PlusIcon className="size-3.5" />
        )}
        {label}
      </button>
      {url && (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${label} on ${provider}`}
          title={`Open on ${provider}`}
          className="inline-flex items-center border-l border-black/10 pr-2.5 pl-2 text-black/35 transition-colors duration-150 hover:bg-black/5 hover:text-black"
        >
          <ExternalLink aria-hidden className="size-3" />
        </a>
      )}
    </span>
  );
}
