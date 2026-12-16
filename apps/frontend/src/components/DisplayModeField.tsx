import { useId } from "react";
import type { DisplayMode } from "@stremlist/shared/constants";
import { cn } from "@/lib/utils";

const modes = [
  { id: "split", label: "Separate", rows: ["mmm", "sss"] },
  { id: "mixed", label: "Together", rows: ["msms"] },
  { id: "movie", label: "Movies", rows: ["mmm"] },
  { id: "series", label: "TV shows", rows: ["sss"] },
] as const;

export function DisplayModeField({
  value,
  choose,
  allowed,
}: {
  value: DisplayMode;
  choose: (mode: DisplayMode) => void;
  allowed?: readonly DisplayMode[];
}) {
  const name = useId();
  return (
    <fieldset className="min-w-0 flex-[3_1_17rem]">
      <legend className="mb-1 text-xs font-semibold text-black/60">
        Show in Stremio
      </legend>
      <div className="grid grid-cols-4 gap-1 sm:gap-1.5">
        {modes.map(({ id, label, rows }) => (
          <label
            key={id}
            className={cn(
              "relative flex h-11 flex-col items-center justify-center gap-1 rounded-lg border text-2xs leading-none font-medium whitespace-nowrap transition-[background-color,border-color,scale] duration-150 ease-out has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ink has-disabled:opacity-40 motion-safe:has-enabled:active:scale-95 sm:h-9 sm:text-xs sm:leading-none pointer-coarse:h-11",
              value === id
                ? "border-brand bg-brand/15 font-semibold ring-1 ring-brand forced-colors:outline"
                : "border-black/10 has-enabled:hover:bg-cloud",
            )}
          >
            <input
              type="radio"
              aria-label={
                id === "movie" || id === "series" ? label + " only" : label
              }
              name={name}
              value={id}
              checked={value === id}
              disabled={allowed && !allowed.includes(id)}
              onChange={() => choose(id)}
              className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
            />
            <span aria-hidden="true" className="flex h-2.5 flex-col gap-0.5">
              {rows.map((row) => (
                <span key={row} className="flex flex-1 justify-center gap-0.5">
                  {Array.from(row, (type, index) => (
                    <span
                      key={index}
                      className={cn(
                        "w-1.5 rounded-xs",
                        type === "m" ? "bg-ink" : "bg-ink/35",
                      )}
                    />
                  ))}
                </span>
              ))}
            </span>
            <span aria-hidden="true">{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
