/**
 * Pull request inbox: pull requests across the GitHub App installation's
 * repositories, with each one's detail and changed files.
 */

import { Hono } from "hono";
import { resolveAppName } from "@open-inspect/shared";
import {
  PULL_REQUEST_INBOX_VIEWER,
  pullRequestInboxQuerySchema,
  type PullRequestInboxResponse,
} from "@open-inspect/shared/types/pull-request-inbox";
import type { InstallationRepository } from "@open-inspect/shared/types/repository-catalog";
import { getGitHubAppConfig } from "../auth/github-app";
import { canonicalUserIdOf } from "../auth/principal";
import { UserStore } from "../db/user-store";
import { createLogger } from "../logger";
import { readCachedInstallationRepositories } from "../repos/cache";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { SourceControlProviderError } from "../source-control";
import { repositoryCredentialScope } from "../source-control/credential-scope";
import { GitHubSourceControlProvider } from "../source-control/providers/github-provider";
import type { Env } from "../types";
import { repositoryParams } from "./repository-params";
import {
  createRouteSourceControlProvider,
  error,
  json,
  requirePermission,
  type RequestContext,
} from "./shared";

const logger = createLogger("router:pull-requests");

function createInboxProvider(env: Env): GitHubSourceControlProvider {
  const appConfig = getGitHubAppConfig(env);
  return new GitHubSourceControlProvider({
    appConfig: appConfig ?? undefined,
    cacheStore: env.REPOS_CACHE,
    userAgent: resolveAppName(env),
  });
}

/** The installation's repositories: the cached catalog, or a live listing when it is cold. */
async function installationRepositories(env: Env): Promise<InstallationRepository[]> {
  try {
    return await readCachedInstallationRepositories(env);
  } catch {
    return await createRouteSourceControlProvider(env).listRepositories();
  }
}

/** The caller's linked GitHub login, or null when they have none. */
async function viewerGitHubLogin(ctx: RequestContext): Promise<string | null> {
  const userId = canonicalUserIdOf(ctx.principal);
  if (!userId) return null;
  const identities = await new UserStore(ctx.db).getIdentitiesForUser(userId);
  return identities.find((identity) => identity.provider === "github")?.providerLogin ?? null;
}

function providerFailure(e: unknown, operation: string, context: Record<string, unknown> = {}) {
  if (e instanceof SourceControlProviderError && e.errorType === "permanent" && !e.httpStatus) {
    logger.warn(`Failed to ${operation}`, { ...context, error: e });
    return error("Pull requests are unavailable", 502);
  }
  logger.error(`Failed to ${operation}`, {
    ...context,
    error: e instanceof Error ? e : String(e),
  });
  return error(`Failed to ${operation}`, 502);
}

async function handleListPullRequests(
  request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  const search = new URL(request.url).searchParams;
  const parsed = pullRequestInboxQuerySchema.safeParse({
    state: search.get("state") ?? undefined,
    reviewer: search.get("reviewer") || undefined,
    author: search.get("author") || undefined,
    q: search.get("q") || undefined,
    after: search.get("after") || undefined,
    before: search.get("before") || undefined,
  });
  if (!parsed.success) return error("Invalid pull request query", 400);
  const query = parsed.data;

  const viewerLogin = await viewerGitHubLogin(ctx);
  const resolveLogin = (value: string | undefined) =>
    value === PULL_REQUEST_INBOX_VIEWER ? viewerLogin : value;
  const reviewerLogin = resolveLogin(query.reviewer);
  const authorLogin = resolveLogin(query.author);

  const empty: PullRequestInboxResponse = {
    items: [],
    totalCount: 0,
    startCursor: null,
    endCursor: null,
    hasNextPage: false,
    hasPreviousPage: false,
    viewerLogin,
  };
  // "Me" without a linked GitHub account matches no one.
  if (reviewerLogin === null || authorLogin === null) return json(empty);

  try {
    const repos = await installationRepositories(env);
    if (repos.length === 0) return json(empty);
    const installed = new Set(repos.map((repo) => repo.fullName.toLowerCase()));
    const owners = [...new Set(repos.map((repo) => repo.owner.toLowerCase()))].sort();
    const page = await createInboxProvider(env).searchInboxPullRequests(
      {
        owners,
        state: query.state,
        reviewerLogin,
        authorLogin,
        text: query.q,
        after: query.after,
        before: query.before,
      },
      (owner, name) => installed.has(`${owner}/${name}`.toLowerCase()),
      { kind: "all" }
    );
    return json({ ...page, viewerLogin } satisfies PullRequestInboxResponse);
  } catch (e) {
    return providerFailure(e, "list pull requests", { trace_id: ctx.trace_id });
  }
}

type PullRequestParams = { owner: string; name: string; number: string };

/** The installed repository and PR number a detail route names, or the response refusing it. */
async function resolvePullRequest(env: Env, params: PullRequestParams) {
  const repository = repositoryParams(params);
  if (repository instanceof Response) return repository;
  const number = Number(params.number);
  if (!Number.isSafeInteger(number) || number <= 0) {
    return error("Pull request number must be a positive integer", 400);
  }
  const access = await createRouteSourceControlProvider(env).checkRepositoryAccess(repository);
  if (!access) return error("Repository not found", 404);
  return {
    config: { owner: repository.owner, name: repository.name, number },
    scope: repositoryCredentialScope([access.repoId]),
  };
}

async function handleGetPullRequest(
  _request: Request,
  env: Env,
  params: PullRequestParams,
  ctx: RequestContext
): Promise<Response> {
  try {
    const resolved = await resolvePullRequest(env, params);
    if (resolved instanceof Response) return resolved;
    const detail = await createInboxProvider(env).getInboxPullRequestDetail(
      resolved.config,
      resolved.scope
    );
    if (!detail) return error("Pull request not found", 404);
    return json({ pullRequest: detail, viewerLogin: await viewerGitHubLogin(ctx) });
  } catch (e) {
    return providerFailure(e, "get pull request", {
      trace_id: ctx.trace_id,
      repo_owner: params.owner,
      repo_name: params.name,
    });
  }
}

async function handleListPullRequestFiles(
  _request: Request,
  env: Env,
  params: PullRequestParams,
  ctx: RequestContext
): Promise<Response> {
  try {
    const resolved = await resolvePullRequest(env, params);
    if (resolved instanceof Response) return resolved;
    return json(
      await createInboxProvider(env).listInboxPullRequestFiles(resolved.config, resolved.scope)
    );
  } catch (e) {
    if (e instanceof SourceControlProviderError && e.httpStatus === 404) {
      return error("Pull request not found", 404);
    }
    return providerFailure(e, "list pull request files", {
      trace_id: ctx.trace_id,
      repo_owner: params.owner,
      repo_name: params.name,
    });
  }
}

/** A person reading in the browser: "me" filters need a user, and no bot reads the inbox. */
const PULL_REQUESTS_READ = admit({
  authentication: { kind: "user" },
  supportedScmProviders: ["github"],
  authorization: requirePermission("repositories.read"),
  cacheControl: "private, no-store",
});

export const pullRequestRoutes = new Hono<ControlPlaneHonoEnv>();

pullRequestRoutes.get("/pull-requests", PULL_REQUESTS_READ, (c) =>
  dispatch(c, handleListPullRequests)
);
pullRequestRoutes.get("/pull-requests/:owner/:name/:number", PULL_REQUESTS_READ, (c) =>
  dispatch(c, handleGetPullRequest)
);
pullRequestRoutes.get("/pull-requests/:owner/:name/:number/files", PULL_REQUESTS_READ, (c) =>
  dispatch(c, handleListPullRequestFiles)
);
