"use client";

import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { createContext, useContext, useState } from "react";
import { cn } from "@/lib/utils";

const OpenContext = createContext(false);

function Collapsible({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  return (
    <OpenContext.Provider value={open}>
      <CollapsiblePrimitive.Root
        data-slot="collapsible"
        {...props}
        open={open}
        onOpenChange={(next) => {
          if (controlledOpen === undefined) setUncontrolledOpen(next);
          onOpenChange?.(next);
        }}
      />
    </OpenContext.Provider>
  );
}

function CollapsibleTrigger({
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleTrigger>) {
  return (
    <CollapsiblePrimitive.CollapsibleTrigger
      data-slot="collapsible-trigger"
      {...props}
    />
  );
}

/**
 * Opens to the height of its content. The reveal animates grid-template-rows,
 * so it stays interruptible and needs no measurement. Closed content becomes
 * hidden when the transition ends, which also takes it out of the tab order.
 * Reduced motion keeps the fade and drops the change of height.
 * The inner wrapper bleeds 4px on each side so focus rings aren't clipped by
 * overflow-hidden.
 */
function CollapsibleContent({
  motion = "default",
  lazy = false,
  className,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleContent>,
  "forceMount"
> & {
  /** Compact disclosures keep their duration while Radix measures the panel. */
  motion?: "default" | "compact" | "instant";
  /**
   * Leaves the content out of the page until it opens for the first time,
   * for panels that a page repeats many times.
   */
  lazy?: boolean;
}) {
  const open = useContext(OpenContext);
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return (
    <CollapsiblePrimitive.CollapsibleContent
      forceMount
      data-slot="collapsible-content"
      className={cn(
        "grid data-[state=closed]:invisible data-[state=closed]:opacity-0 data-[state=closed]:grid-rows-[0fr] data-[state=open]:grid-rows-[1fr]",
        motion !== "instant" &&
          "transition-[grid-template-rows,opacity,visibility] ease-out-quint motion-reduce:transition-[opacity,visibility]",
        motion === "instant"
          ? "transition-none"
          : motion === "compact"
            ? "duration-200!"
            : "data-[state=closed]:duration-200 data-[state=open]:duration-250",
        className,
      )}
      {...props}
      inert={!open}
    >
      <div className="-mx-1 min-h-0 overflow-hidden px-1">
        {(!lazy || opened) && children}
      </div>
    </CollapsiblePrimitive.CollapsibleContent>
  );
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
