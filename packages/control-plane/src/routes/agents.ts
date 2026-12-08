import { Hono } from "hono";
import { agentInputSchema, type ParsedAgentInput } from "@open-inspect/shared/types/agents";
import { isValidModel, isValidReasoningEffort } from "@open-inspect/shared/models";
import { canonicalUserIdOf } from "../auth/principal";
import { AgentNameConflictError, AgentStore } from "../db/agents";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import type { Env } from "../types";
import { parseBody } from "./body";
import {
  error,
  json,
  type RequestContext,
  requirePermission,
  resolveRepoOrError,
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  SCM_AGNOSTIC_USER_OR_SERVICE_ROUTE,
} from "./shared";
import {
  authorizeWorkspaceRepositories,
  type RepositoryAuthorizationTarget,
} from "./workspace-repository-authorization";

const log = createLogger("router:agents");

type AgentAuditEvent = {
  action: "agent.created" | "agent.updated" | "agent.deleted";
  agent_id: string;
};

function audit(ctx: RequestContext, event: AgentAuditEvent): void {
  log.info("agents.audit", {
    event: "agents.audit",
    actor_user_id: canonicalUserIdOf(ctx.principal),
    request_id: ctx.request_id,
    trace_id: ctx.trace_id,
    ...event,
  });
}

/** Check the model and repositories an agent names, or answer the route's error. */
async function validateAgentInput(
  env: Env,
  ctx: RequestContext,
  input: ParsedAgentInput
): Promise<Response | null> {
  if (input.model && !isValidModel(input.model)) return error("Unknown model", 400);
  if (input.reasoningEffort) {
    if (!input.model) return error("reasoningEffort requires a model", 400);
    if (!isValidReasoningEffort(input.model, input.reasoningEffort)) {
      return error("Invalid reasoning effort for this model", 400);
    }
  }
  if (input.repositories.length === 0) return null;
  const resolved: RepositoryAuthorizationTarget[] = [];
  for (const repository of input.repositories) {
    const access = await resolveRepoOrError(
      env,
      repository.repoOwner,
      repository.repoName,
      ctx,
      log
    );
    resolved.push({ owner: access.repoOwner, name: access.repoName, repoId: access.repoId });
  }
  return authorizeWorkspaceRepositories(ctx, { repositories: resolved });
}

function agentWriteError(e: unknown): Response {
  if (e instanceof AgentNameConflictError) return error(e.message, 409);
  throw e;
}

async function handleListAgents(
  _request: Request,
  _env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  return json({ agents: await new AgentStore(ctx.db).list() });
}

async function handleGetAgent(
  _request: Request,
  _env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const agent = await new AgentStore(ctx.db).get(params.id);
  return agent ? json({ agent }) : error("Agent not found", 404);
}

async function handleCreateAgent(
  request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  const userId = canonicalUserIdOf(ctx.principal);
  if (!userId) return error("Canonical user required", 403);
  const parsed = await parseBody(request, agentInputSchema);
  if (parsed instanceof Response) return parsed;
  const invalid = await validateAgentInput(env, ctx, parsed);
  if (invalid) return invalid;
  try {
    const agent = await new AgentStore(ctx.db).create(parsed, userId);
    audit(ctx, { action: "agent.created", agent_id: agent.id });
    return json({ agent }, 201);
  } catch (e) {
    return agentWriteError(e);
  }
}

async function handleUpdateAgent(
  request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const parsed = await parseBody(request, agentInputSchema);
  if (parsed instanceof Response) return parsed;
  const invalid = await validateAgentInput(env, ctx, parsed);
  if (invalid) return invalid;
  try {
    const agent = await new AgentStore(ctx.db).update(params.id, parsed);
    if (!agent) return error("Agent not found", 404);
    audit(ctx, { action: "agent.updated", agent_id: agent.id });
    return json({ agent });
  } catch (e) {
    return agentWriteError(e);
  }
}

async function handleDeleteAgent(
  _request: Request,
  _env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const deleted = await new AgentStore(ctx.db).delete(params.id);
  if (!deleted) return error("Agent not found", 404);
  audit(ctx, { action: "agent.deleted", agent_id: params.id });
  return json({ ok: true });
}

const AGENTS_READ = admit({
  ...SCM_AGNOSTIC_USER_OR_SERVICE_ROUTE,
  authorization: requirePermission("agents.read"),
});
/** Creating, editing and deleting agents stays with people. */
const AGENTS_MANAGE = admit({
  ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  authorization: requirePermission("agents.manage"),
});

export const agentRoutes = new Hono<ControlPlaneHonoEnv>();

agentRoutes.get("/agents", AGENTS_READ, (c) => dispatch(c, handleListAgents));
agentRoutes.get("/agents/:id", AGENTS_READ, (c) => dispatch(c, handleGetAgent));
agentRoutes.post("/agents", AGENTS_MANAGE, (c) => dispatch(c, handleCreateAgent));
agentRoutes.put("/agents/:id", AGENTS_MANAGE, (c) => dispatch(c, handleUpdateAgent));
agentRoutes.delete("/agents/:id", AGENTS_MANAGE, (c) => dispatch(c, handleDeleteAgent));
