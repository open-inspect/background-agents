import useSWR, { mutate as mutateSWR } from "swr";
import { z } from "zod";
import {
  agentDetailResponseSchema,
  listAgentsResponseSchema,
  type Agent,
  type AgentInput,
} from "@open-inspect/shared/types/agents";
import { useAuthSession } from "@/lib/auth-session";
import { browserApiJson } from "@/lib/browser-api-json";
import type { BrowserApiPath } from "@/lib/browser-api-fetch";

export const AGENTS_KEY = "/api/agents";

const okResponseSchema = z.object({ ok: z.literal(true) });

function agentPath(id: string): BrowserApiPath {
  return `${AGENTS_KEY}/${encodeURIComponent(id)}`;
}

/** The workspace's custom agents, or none while signed out. */
export function useAgents(enabled = true) {
  const { data: session, status } = useAuthSession();
  const { data, isLoading, error, mutate } = useSWR(
    enabled && session ? AGENTS_KEY : null,
    (path: BrowserApiPath) =>
      browserApiJson(path, listAgentsResponseSchema, "Failed to load agents")
  );
  return {
    agents: data?.agents ?? [],
    loading: enabled && (status === "loading" || isLoading),
    error,
    mutate,
  };
}

export function useAgent(id: string | null) {
  const { data: session } = useAuthSession();
  const { data, isLoading, error } = useSWR(session && id ? agentPath(id) : null, (path) =>
    browserApiJson(path, agentDetailResponseSchema, "Failed to load agent")
  );
  return { agent: data?.agent, loading: isLoading, error };
}

export async function createAgent(input: AgentInput): Promise<Agent> {
  const { agent } = await browserApiJson(
    AGENTS_KEY,
    agentDetailResponseSchema,
    "Failed to create agent",
    { method: "POST", body: JSON.stringify(input) }
  );
  await mutateSWR(AGENTS_KEY);
  return agent;
}

export async function updateAgent(id: string, input: AgentInput): Promise<Agent> {
  const { agent } = await browserApiJson(
    agentPath(id),
    agentDetailResponseSchema,
    "Failed to update agent",
    { method: "PUT", body: JSON.stringify(input) }
  );
  await Promise.all([mutateSWR(AGENTS_KEY), mutateSWR(agentPath(id), { agent })]);
  return agent;
}

export async function deleteAgent(id: string): Promise<void> {
  await browserApiJson(agentPath(id), okResponseSchema, "Failed to delete agent", {
    method: "DELETE",
  });
  await mutateSWR(AGENTS_KEY);
}
