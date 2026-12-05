/**
 * Sandbox-authenticated broker for the optional reviewer GitHub App.
 * The review POST alone uses this App, so PRs opened by the main App can be
 * approved. Other GitHub calls retain their existing credential.
 *
 * Mint on demand (with the installation-token cache), not at sandbox launch:
 * a review can outlive a token. Admission binds the sandbox to params.id and
 * no-store prevents downstream caching of the write credential.
 *
 * Admission alone would hand the token to any session's sandbox, so the handler
 * also requires a review flow. Either a GitHub bot review session: spawned by the
 * GitHub bot for a review request or auto-review, not for a PR comment or
 * review-thread mention, whose prompt must not approve. Or a run of a GitHub pull
 * request event automation, whose prompt its author wrote to act on that pull
 * request. `spawn_source`, `github_review` and `automation_id` come from the
 * authenticated creating principal; the sandbox controls none of them. A session
 * stays open to collaborators' follow-up prompts, so the token is further issued
 * only while the session is processing the flow's own prompt (the GitHub bot's,
 * or one the scheduler queued for that automation): a collaborator cannot steer
 * the agent into approving under the reviewer App.
 *
 * The token covers only the repository the sandbox names as the one under
 * review, and only when that repository is a member of the session within the
 * owner team's current grants. Nothing persisted records which member is under
 * review (an environment launch orders members by the environment), and
 * requesting the session's other repositories would fail wherever the
 * reviewer App is not installed on them.
 */

import { resolveAppName } from "@open-inspect/shared/app-name";
import { parseRepositoryFullName } from "@open-inspect/shared/types/repositories";
import { Hono } from "hono";
import { getCachedInstallationToken, getGitHubReviewerAppConfig } from "../auth/github-app";
import { AutomationStore } from "../db/automation-store";
import type { SqlDatabase } from "../db/sql-database";
import { SessionIndexStore, type SessionEntry } from "../db/session-index";
import { SessionRepositoryStore } from "../db/session-repositories";
import { createLogger } from "../logger";
import { readCachedInstallationRepositories } from "../repos/cache";
import { admit } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { activePromptAuthorSchema } from "../session/active-prompt-author";
import { SessionInternalPaths } from "../session/contracts";
import type { SessionRuntimeClient } from "../session/runtime-client";
import { resolveRepositoryCredentialScope } from "../source-control/repository-scope";
import type { Env } from "../types";
import {
  error,
  json,
  NO_AUTHORIZATION,
  SCM_AGNOSTIC_SANDBOX_ROUTE,
  type SandboxRouteContext,
} from "./shared";
import { dispatchSession } from "./session-route";

const logger = createLogger("router:github-reviewer-token");

/**
 * The only permission the review POST needs. Requesting it narrows the minted
 * token below whatever the reviewer App's installation was granted.
 */
export const REVIEWER_TOKEN_PERMISSIONS = { pull_requests: "write" } as const;

export const githubReviewerTokenRoutes = new Hono<ControlPlaneHonoEnv>();

type ReviewerTokenContext = SandboxRouteContext & { sessionRuntime: SessionRuntimeClient };

/**
 * Who queued the prompt the session is processing right now. `source` alone is caller-chosen, so
 * the GitHub bot's prompt also needs a `github:` author, a namespace only the GitHub bot's service
 * principal may assert. `automationId` comes from the prompt's callback context, which only the
 * scheduler attaches. A collaborator's follow-up prompt (web, PAT, Slack, Linear) or an agent's
 * matches neither, and no processing prompt at all fails closed.
 */
async function activePromptOrigin(
  ctx: ReviewerTokenContext,
  sessionId: string
): Promise<{ isGitHubBotPrompt: boolean; automationId: string | null; source: string | null }> {
  const response = await ctx.sessionRuntime.fetch(
    sessionId,
    SessionInternalPaths.activePromptAuthor
  );
  if (!response.ok) return { isGitHubBotPrompt: false, automationId: null, source: null };
  const parsed = activePromptAuthorSchema.safeParse(await response.json());
  if (!parsed.success) return { isGitHubBotPrompt: false, automationId: null, source: null };
  const { source, userId, automationId } = parsed.data;
  return {
    isGitHubBotPrompt: source === "github" && userId.startsWith("github:"),
    automationId: automationId ?? null,
    source: source ?? null,
  };
}

/** Event types whose runs act on one pull request, so their prompt may submit its review. */
function isPullRequestEventType(eventType: string | null): boolean {
  return eventType?.startsWith("pull_request.") ?? false;
}

/**
 * Which review flow may submit through this session, or null when none may. Both markers are set
 * by the authenticated principal that created the session, never by its sandbox: the GitHub bot's
 * review marker, or the scheduler's link to the automation whose run the session serves. An
 * automation qualifies only while it is a GitHub pull request event automation.
 */
async function reviewFlow(
  db: SqlDatabase,
  session: SessionEntry
): Promise<"github-bot" | "automation" | null> {
  if (session.spawnSource === "github-bot") {
    return (await new SessionIndexStore(db).isGitHubReview(session.id)) ? "github-bot" : null;
  }
  if (session.spawnSource === "automation" && session.automationId) {
    const automation = await new AutomationStore(db).getById(session.automationId);
    return automation?.trigger_type === "github_event" &&
      isPullRequestEventType(automation.event_type)
      ? "automation"
      : null;
  }
  return null;
}

async function handleReviewerToken(
  request: Request,
  env: Env,
  params: { id: string },
  ctx: ReviewerTokenContext
): Promise<Response> {
  const reviewerAppConfig = getGitHubReviewerAppConfig(env);
  if (!reviewerAppConfig) {
    return error("No reviewer app configured", 404);
  }

  const session = await new SessionIndexStore(ctx.db).get(params.id);
  const flow = session ? await reviewFlow(ctx.db, session) : null;
  if (!session || !flow) {
    logger.warn("review_token.session_not_eligible", {
      event: "review_token.session_not_eligible",
      session_id: params.id,
      spawn_source: session?.spawnSource ?? null,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error(
      "Reviewer token is only issued to GitHub bot review sessions and pull request automation runs",
      403
    );
  }

  const activePrompt = await activePromptOrigin(ctx, params.id);
  const promptEligible =
    flow === "github-bot"
      ? activePrompt.isGitHubBotPrompt
      : activePrompt.automationId === session.automationId;
  if (!promptEligible) {
    logger.warn("review_token.prompt_not_eligible", {
      event: "review_token.prompt_not_eligible",
      session_id: params.id,
      review_flow: flow,
      prompt_source: activePrompt.source,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error(
      flow === "github-bot"
        ? "Reviewer token is only issued during the GitHub bot's review prompt"
        : "Reviewer token is only issued during the automation's own prompt",
      403
    );
  }

  const requested = parseRepositoryFullName(
    new URL(request.url).searchParams.get("repository") ?? ""
  );
  if (!requested) {
    return error("repository must name the reviewed repository as owner/name", 400);
  }

  const members = await new SessionRepositoryStore(ctx.db).listRepositoryIds(params.id);
  const repositories = members.length
    ? members
    : session.repoOwner && session.repoName
      ? [{ repoOwner: session.repoOwner, repoName: session.repoName, repoId: null }]
      : [];
  const reviewed = repositories.find(
    (repository) =>
      repository.repoOwner.toLowerCase() === requested.repoOwner.toLowerCase() &&
      repository.repoName.toLowerCase() === requested.repoName.toLowerCase()
  );
  if (!reviewed) {
    logger.warn("review_token.repository_not_in_session", {
      event: "review_token.repository_not_in_session",
      session_id: params.id,
      repository: `${requested.repoOwner}/${requested.repoName}`.toLowerCase(),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Reviewer token is only issued for a repository of this session", 403);
  }

  try {
    const scope = await resolveRepositoryCredentialScope(
      ctx.db,
      [reviewed],
      session.ownerTeamId,
      () => readCachedInstallationRepositories(env)
    );
    const token = await getCachedInstallationToken(
      reviewerAppConfig,
      { cacheStore: env.REPOS_CACHE, userAgent: resolveAppName(env) },
      { scope, permissions: REVIEWER_TOKEN_PERMISSIONS }
    );
    return json({ token });
  } catch (cause) {
    logger.error("review_token.mint_failed", {
      event: "review_token.mint_failed",
      session_id: params.id,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      error: cause instanceof Error ? cause : String(cause),
    });
    return error("Failed to mint reviewer token", 502);
  }
}

githubReviewerTokenRoutes.get(
  "/sessions/:id/review-token",
  admit({
    ...SCM_AGNOSTIC_SANDBOX_ROUTE,
    cacheControl: "no-store",
    authorization: NO_AUTHORIZATION,
  }),
  (c) => dispatchSession(c, handleReviewerToken)
);
