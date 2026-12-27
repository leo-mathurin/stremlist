import * as React from "react";
import { cn } from "@/lib/utils";
import * as TogglePrimitive from "@radix-ui/react-toggle";

function Toggle({
  className,
  ...props
}: React.ComponentProps<typeof TogglePrimitive.Root>) {
  return (
    <TogglePrimitive.Root
      data-slot="toggle"
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-[color,box-shadow] outline-none hover:bg-muted hover:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[state=on]:bg-accent data-[state=on]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "rounded-xl bg-white font-semibold text-black/60 shadow-xs ring-1 ring-black/5 transition-[color,background-color,box-shadow,scale] duration-150 ease-out hover:bg-white hover:text-ink hover:ring-black/10 active:scale-[0.97] motion-reduce:active:scale-100 aria-disabled:opacity-50 aria-disabled:active:scale-100 data-[state=on]:bg-ink data-[state=on]:text-white data-[state=on]:hover:bg-black",
        "h-9 px-2.5 text-xs",
        className,
      )}
      {...props}
    />
  );
}

export { Toggle };
