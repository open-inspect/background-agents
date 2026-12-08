"use client";

import Link from "next/link";
import { CollapsedSidebarControls, useSidebarContext } from "@/components/sidebar-layout";
import { AgentsIcon, ChevronRightIcon } from "@/components/ui/icons";

/** The Agents › page header shared by the agent create and edit pages. */
export function AgentsBreadcrumb({ current }: { current: string }) {
  const { isOpen } = useSidebarContext();
  return (
    <header className="shrink-0 border-b border-border-muted">
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 px-4 py-3 text-sm">
        {!isOpen && <CollapsedSidebarControls />}
        <Link
          href="/agents"
          className="flex items-center gap-1.5 text-muted-foreground transition hover:text-foreground"
        >
          <AgentsIcon className="h-4 w-4" />
          Agents
        </Link>
        <ChevronRightIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        <span className="truncate text-foreground" aria-current="page">
          {current}
        </span>
      </nav>
    </header>
  );
}
