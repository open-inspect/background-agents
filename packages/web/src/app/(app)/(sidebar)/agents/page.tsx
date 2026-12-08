"use client";

import Link from "next/link";
import { CollapsedSidebarControls, useSidebarContext } from "@/components/sidebar-layout";
import { AgentAvatar } from "@/components/agents/agent-avatar";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { AgentsIcon, ChevronRightIcon, PlusIcon } from "@/components/ui/icons";
import { useAgents } from "@/hooks/use-agents";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { getModelDisplayName } from "@open-inspect/shared/models";

export default function AgentsPage() {
  const { isOpen } = useSidebarContext();
  const { agents, loading, error } = useAgents();
  const { hasPermission } = useCurrentUserAuthorization();
  const canManage = hasPermission("agents.manage");

  return (
    <div className="flex h-full flex-col">
      {!isOpen && (
        <header className="shrink-0 border-b border-border-muted">
          <div className="px-4 py-3">
            <CollapsedSidebarControls />
          </div>
        </header>
      )}

      <div className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
        <div className="mx-auto max-w-3xl">
          <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <h1 className="text-2xl font-semibold text-foreground sm:text-3xl">Agents</h1>
            {canManage && agents.length > 0 && (
              <Button size="sm" asChild>
                <Link href="/agents/new" className="flex items-center gap-1.5">
                  <PlusIcon className="h-4 w-4" />
                  New agent
                </Link>
              </Button>
            )}
          </div>

          {error ? (
            <ErrorBanner role="alert">Couldn&apos;t load agents.</ErrorBanner>
          ) : loading ? (
            <p className="text-sm text-muted-foreground">Loading agents…</p>
          ) : agents.length === 0 ? (
            <div className="flex flex-col items-center gap-3 border-y border-border-muted px-6 py-16 text-center">
              <AgentsIcon className="h-10 w-10 text-foreground" />
              <h2 className="text-lg font-semibold text-foreground">
                {canManage ? "Create your first agent" : "No agents yet"}
              </h2>
              <p className="max-w-sm text-sm text-muted-foreground">
                {canManage
                  ? "Create an agent to handle specialized tasks and workflows."
                  : "An administrator can create agents for specialized tasks and workflows."}
              </p>
              {canManage && (
                <Button size="sm" asChild className="mt-3">
                  <Link href="/agents/new" className="flex items-center gap-1.5">
                    <PlusIcon className="h-4 w-4" />
                    Create agent
                  </Link>
                </Button>
              )}
            </div>
          ) : (
            <ul className="divide-y divide-border-muted border-y border-border-muted">
              {agents.map((agent) => {
                const content = (
                  <>
                    <AgentAvatar name={agent.name} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {agent.name}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {agent.description || "No description"}
                      </span>
                    </span>
                    <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">
                      {agent.model ? getModelDisplayName(agent.model) : "Each person’s default"}
                    </span>
                    {canManage && (
                      <ChevronRightIcon
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    )}
                  </>
                );
                return (
                  <li key={agent.id}>
                    {canManage ? (
                      <Link
                        href={`/agents/${encodeURIComponent(agent.id)}`}
                        className="flex items-center gap-3 px-2 py-3 transition hover:bg-muted/60"
                      >
                        {content}
                      </Link>
                    ) : (
                      <div className="flex items-center gap-3 px-2 py-3">{content}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
