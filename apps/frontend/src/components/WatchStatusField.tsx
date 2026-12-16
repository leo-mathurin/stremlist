import { use, useId } from "react";
import { Eye, EyeOff, Loader2, Info } from "lucide-react";
import type { CatalogSettings } from "@stremlist/shared/catalog-settings";
import { describeSourceRef } from "@stremlist/shared/providers";
import type { SourceId } from "@stremlist/shared/providers";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { WatchStatusContext } from "./WatchStatusContext";

const actionLabels = {
  save: "Save setup",
  upgrade: "Upgrade to private URL",
  connect: "Connect Stremio",
};

function overlap(sources: SourceId[]) {
  let progress = false;
  for (const { provider, sourceRef } of sources) {
    const { kind } = describeSourceRef(provider, sourceRef);
    if (kind === "history" || sourceRef === "me/completed")
      return "This list includes watch history. Hiding watched titles may leave it empty.";
    if (kind === "up_next" || sourceRef === "me/continue-watching")
      progress = true;
  }
  return progress
    ? "This list already uses viewing progress. Your Stremio history may differ."
    : null;
}

export function WatchStatusField({
  settings,
  onChange,
  sources = [],
}: {
  settings: CatalogSettings;
  onChange: (value: CatalogSettings) => void;
  sources?: SourceId[];
}) {
  const { linked, action, busy } = use(WatchStatusContext);
  const name = useId();
  const checked = !!settings.hideWatched;
  const warning = checked && linked && overlap(sources);
  const choose = (hide: boolean) =>
    onChange({ ...settings, hideWatched: hide ? true : undefined });
  if (!action && !linked) return null;
  return (
    <div className="mt-3 space-y-2">
      {linked ? (
        <fieldset className="min-w-0" aria-describedby={name + "-hint"}>
          <legend className="mb-1 text-xs font-semibold text-black/60">
            Watch status in Stremio
          </legend>
          <div className="grid grid-cols-2 gap-1.5">
            {[false, true].map((hide) => {
              const Icon = hide ? EyeOff : Eye;
              return (
                <label
                  key={String(hide)}
                  className={cn(
                    "relative flex h-11 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium transition-[background-color,border-color,scale] duration-150 ease-out has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ink motion-safe:has-enabled:active:scale-95 sm:h-9 pointer-coarse:h-11",
                    checked === hide
                      ? "border-brand bg-brand/15 font-semibold ring-1 ring-brand forced-colors:outline"
                      : "border-black/10 hover:bg-cloud",
                  )}
                >
                  <input
                    type="radio"
                    name={name}
                    checked={checked === hide}
                    onChange={() => choose(hide)}
                    className="absolute inset-0 size-full cursor-pointer opacity-0"
                  />
                  <Icon className="size-3.5" aria-hidden="true" />
                  {hide ? "Hide watched" : "Show all"}
                </label>
              );
            })}
          </div>
          <p
            id={name + "-hint"}
            className="mt-1.5 text-xs text-pretty text-black/55"
          >
            {checked
              ? "Shows return when a new episode airs."
              : "You can hide movies you’ve seen and shows you’re caught up on."}
          </p>
        </fieldset>
      ) : (
        action && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-black/10 px-3 py-2.5">
            <div className="flex min-w-0 flex-[1_1_15rem] items-center gap-2.5">
              <img
                src="/stremio.png"
                width={32}
                height={32}
                alt=""
                className="size-8 shrink-0"
              />
              <div className="min-w-0">
                <p className="text-sm font-semibold">Hide watched titles</p>
                <p className="text-xs text-pretty text-black/60">
                  {busy
                    ? "Confirm the connection in the Stremio tab."
                    : action.kind === "save"
                      ? "Save your setup to connect Stremio."
                      : action.kind === "upgrade"
                        ? "Connect Stremio with a private Addon URL."
                        : checked
                          ? "Reconnect to hide watched titles again."
                          : "Use your Stremio history to show only what’s left to watch."}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
              {checked && (
                <Button
                  type="button"
                  size="pill-sm"
                  variant="quiet"
                  onClick={() => choose(false)}
                >
                  Show all
                </Button>
              )}
              <Button
                type="button"
                size="pill-sm"
                variant="dark"
                className="max-sm:h-10 max-sm:grow"
                disabled={busy || action.disabled}
                onClick={action.run}
              >
                {busy && (
                  <Loader2
                    className="size-3.5 animate-spin"
                    aria-hidden="true"
                  />
                )}
                {busy ? "Connecting…" : actionLabels[action.kind]}
              </Button>
            </div>
          </div>
        )
      )}
      {warning && (
        <p className="flex items-start gap-1.5 text-xs text-pretty text-black/60">
          <Info className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          {warning}
        </p>
      )}
    </div>
  );
}
