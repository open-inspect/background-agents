"use client";

import { useId } from "react";
import { ChevronRightIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";

/** A heading-led section of the automation form. */
export function AutomationFormSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h2 id={headingId} className="text-lg font-medium text-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * A section of optional settings, folded away until opened. Its content stays mounted while
 * closed, so its fields keep their values and the form can still read them.
 */
export function CollapsibleFormSection({
  title,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const contentId = useId();
  return (
    <section className="border-b border-border-muted">
      <h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={() => onOpenChange(!open)}
          className="flex w-full items-center gap-2 py-3 text-left text-lg font-medium text-foreground"
        >
          <ChevronRightIcon
            className={cn(
              "w-4 h-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90"
            )}
          />
          {title}
        </button>
      </h2>
      <div id={contentId} hidden={!open} className="space-y-6 pb-6">
        {children}
      </div>
    </section>
  );
}
