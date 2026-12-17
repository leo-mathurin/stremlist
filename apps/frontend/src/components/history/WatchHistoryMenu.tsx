import { ChevronDown } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Mark } from "./Mark";
import { type Choices, sourceName } from "./options";

export function WatchHistoryMenu({ options, describedBy }: Choices) {
  const chosen = options.filter((o) => o.selected);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-describedby={describedBy}
          className="@container mt-2.5 flex min-h-10 w-full items-center gap-2 rounded-xl border border-black/10 px-3 text-xs font-medium shadow-xs transition-colors hover:bg-cloud focus-visible:outline-2 focus-visible:outline-brand"
        >
          <span className="text-left text-black/60">
            Use watch history from
          </span>
          <span className="ml-auto flex shrink-0 -space-x-1">
            {chosen.map((o) => (
              <span
                key={o.id}
                className="rounded-full bg-white ring-2 ring-white"
              >
                <Mark id={o.id} />
              </span>
            ))}
          </span>
          {chosen.length === 1 ? (
            <span>{sourceName(chosen[0].id)}</span>
          ) : (
            <span className="shrink-0 @max-[18rem]:sr-only">
              {chosen.length} sources
            </span>
          )}
          <ChevronDown className="size-4 shrink-0 text-black/50" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {options.map(({ id, connected, selected, toggle }) => (
          <DropdownMenuCheckboxItem
            className="min-h-10"
            key={id}
            checked={selected}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={toggle}
          >
            <Mark id={id} />
            {sourceName(id)}
            {!connected && (
              <span className="text-xs text-black/55">Offline</span>
            )}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
