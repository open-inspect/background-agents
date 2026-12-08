"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AgentForm } from "@/components/agents/agent-form";
import { AgentsBreadcrumb } from "@/components/agents/agents-breadcrumb";
import { createAgent } from "@/hooks/use-agents";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";

export default function NewAgentPage() {
  const router = useRouter();
  const { hasPermission, loading } = useCurrentUserAuthorization();
  const canManage = hasPermission("agents.manage");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!loading && !canManage) router.replace("/agents");
  }, [loading, canManage, router]);

  if (loading || !canManage) return null;

  return (
    <div className="flex h-full flex-col">
      <AgentsBreadcrumb current="New agent" />
      <div className="min-h-0 flex-1">
        <AgentForm
          mode="create"
          submitting={submitting}
          error={error}
          onCancel={() => router.push("/agents")}
          onSubmit={async (input) => {
            setSubmitting(true);
            setError("");
            try {
              await createAgent(input);
              router.push("/agents");
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : "Failed to create agent");
              setSubmitting(false);
            }
          }}
        />
      </div>
    </div>
  );
}
