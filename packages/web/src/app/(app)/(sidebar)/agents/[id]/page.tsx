"use client";

import { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AgentForm } from "@/components/agents/agent-form";
import { AgentsBreadcrumb } from "@/components/agents/agents-breadcrumb";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { deleteAgent, updateAgent, useAgent } from "@/hooks/use-agents";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";

export default function EditAgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const { hasPermission, loading: authorizationLoading } = useCurrentUserAuthorization();
  const canManage = hasPermission("agents.manage");
  const { agent, loading, error: loadError } = useAgent(id);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!authorizationLoading && !canManage) router.replace("/agents");
  }, [authorizationLoading, canManage, router]);

  if (authorizationLoading || !canManage) return null;

  return (
    <div className="flex h-full flex-col">
      <AgentsBreadcrumb current={agent?.name ?? "Agent"} />
      <div className="min-h-0 flex-1">
        {loadError ? (
          <div className="p-6">
            <ErrorBanner role="alert">Couldn&apos;t load this agent.</ErrorBanner>
          </div>
        ) : loading || !agent ? (
          <p className="p-6 text-sm text-muted-foreground">Loading agent…</p>
        ) : (
          <AgentForm
            key={agent.id}
            mode="edit"
            agent={agent}
            submitting={submitting}
            error={error}
            onCancel={() => router.push("/agents")}
            onSubmit={async (input) => {
              setSubmitting(true);
              setError("");
              try {
                await updateAgent(agent.id, input);
                router.push("/agents");
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "Failed to update agent");
                setSubmitting(false);
              }
            }}
            footerStart={
              <Button
                type="button"
                variant="destructive"
                disabled={submitting}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </Button>
            }
          />
        )}
      </div>
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {agent?.name ?? "this agent"}?</AlertDialogTitle>
            <AlertDialogDescription>
              People can no longer start sessions with it. Sessions already started with it keep its
              instructions.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (!agent) return;
                try {
                  await deleteAgent(agent.id);
                  router.push("/agents");
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : "Failed to delete agent");
                }
              }}
            >
              Delete agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
