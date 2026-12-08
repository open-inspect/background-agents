import type {
  Env,
  MergeGroupChecksRequestedPayload,
  PullRequestOpenedPayload,
  PullRequestUpdatedPayload,
  ReviewRequestedPayload,
  IssueCommentPayload,
  ReviewCommentPayload,
} from "./types";
import type { Logger } from "./logger";
import { buildCodeReviewPrompt, buildCommentActionPrompt } from "./prompts";
import { requestedReviewerPayloadSchema } from "./payload-schemas";
import { containsBotMention, isReviewCommand, stripBotMention } from "./github-mention";
import { parseInlinePromptFlags } from "@open-inspect/shared/inline-prompt-flags";
import { startSession, type HandlerResult } from "./session-startup";
import { fetchPullRequest, generateInstallationToken, postCommitStatus } from "./github-auth";
import { resolveAppName } from "@open-inspect/shared/app-name";
import { matchGitHubReviewSkippedBranch } from "@open-inspect/shared/types/integrations";
import { GITHUB_REVIEW_STATUS_CONTEXT } from "@open-inspect/shared/types/session-api";
import { encodeRepositoryPathSegments } from "@open-inspect/shared/types/repositories";
import type { AutoReviewTrigger } from "./auto-review-policy";
import { getGitHubConfig } from "./utils/integration-config";

export type { HandlerResult } from "./session-startup";

/** GitHub logins are case-insensitive. */
function isBotLogin(login: string | undefined, botUsername: string): boolean {
  return login?.toLowerCase() === botUsername.toLowerCase();
}

/**
 * The logins a review request may name to reach this bot: the webhook App itself and, when a
 * second App submits the reviews, that App too — it is the one GitHub lists as the reviewer, so
 * the re-request button on a PR it reviewed names it, never the webhook App.
 */
export function reviewRequestLogins(
  env: Pick<Env, "GITHUB_BOT_USERNAME" | "GITHUB_REVIEWER_USERNAME">
): string[] {
  const reviewerLogin = env.GITHUB_REVIEWER_USERNAME?.trim();
  return reviewerLogin ? [env.GITHUB_BOT_USERNAME, reviewerLogin] : [env.GITHUB_BOT_USERNAME];
}

function isReviewRequestLogin(
  login: string | undefined,
  acceptedLogins: readonly string[]
): boolean {
  return acceptedLogins.some((accepted) => isBotLogin(login, accepted));
}

export function isReviewRequestedForBot(
  payload: unknown,
  acceptedLogins: readonly string[]
): boolean {
  const parsed = requestedReviewerPayloadSchema.safeParse(payload);
  if (!parsed.success) return false;
  return isReviewRequestLogin(parsed.data.requested_reviewer?.login, acceptedLogins);
}

/**
 * The code-review prompt fields that follow from the account whose token submits the review: the
 * reviewer App when one is configured, otherwise the webhook App. `isSelfReview` holds when GitHub
 * would refuse that account's approval as the PR's author; `hasReviewerApp` makes the prompt fetch
 * the reviewer App's token before the review POST.
 */
function reviewIdentityFields(
  env: Pick<Env, "GITHUB_BOT_USERNAME" | "GITHUB_REVIEWER_USERNAME">,
  author: string
): { isSelfReview: boolean; hasReviewerApp: boolean } {
  const reviewerLogin = env.GITHUB_REVIEWER_USERNAME?.trim();
  return {
    isSelfReview: isBotLogin(author, reviewerLogin || env.GITHUB_BOT_USERNAME),
    hasReviewerApp: Boolean(reviewerLogin),
  };
}

/**
 * Starts a code review session of a pull request. Every path that reviews runs this one prompt,
 * under the account `reviewIdentityFields` names, so a review started by a review request, by a PR
 * opening, or by the `review` command behaves the same.
 */
function startCodeReview(
  env: Env,
  log: Logger,
  traceId: string,
  params: {
    repository: ReviewRequestedPayload["repository"];
    sender: ReviewRequestedPayload["sender"];
    pullRequest: ReviewRequestedPayload["pull_request"];
    action: "review" | "auto_review";
    reactionPath: string;
    autoReview?: AutoReviewTrigger;
  }
): Promise<HandlerResult> {
  const { repository: repo, pullRequest: pr } = params;
  return startSession(env, log, traceId, {
    repository: repo,
    sender: params.sender,
    pullNumber: pr.number,
    title: `GitHub: Review PR #${pr.number}`,
    action: params.action,
    reactionPath: params.reactionPath,
    headSha: pr.head.sha,
    autoReview: params.autoReview,
    buildPrompt: (config) =>
      buildCodeReviewPrompt({
        owner: repo.owner.login,
        repo: repo.name,
        number: pr.number,
        title: pr.title,
        body: pr.body,
        author: pr.user.login,
        base: pr.base.ref,
        head: pr.head.ref,
        isPublic: !repo.private,
        codeReviewInstructions: config.codeReviewInstructions,
        ...reviewIdentityFields(env, pr.user.login),
      }),
  });
}

/**
 * Starts the review a review request starts, for a comment `isReviewCommand` accepts. The comment
 * is only the trigger: its text never reaches the prompt.
 */
async function handleReviewCommand(
  env: Env,
  log: Logger,
  payload: IssueCommentPayload,
  traceId: string
): Promise<HandlerResult> {
  const { issue, comment, repository: repo, sender } = payload;
  const userAgent = resolveAppName(env);
  const token = await generateInstallationToken({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    installationId: env.GITHUB_APP_INSTALLATION_ID,
    userAgent,
  });
  const pr = await fetchPullRequest(token, repo.owner.login, repo.name, issue.number, userAgent);
  if (!pr) {
    throw new Error(`Review command: pull request #${issue.number} could not be read`);
  }
  if (pr.state !== "open") {
    log.debug("handler.review_command_pr_not_open", {
      trace_id: traceId,
      issue_number: issue.number,
    });
    return { outcome: "skipped", skip_reason: "pull_request_not_open" };
  }
  return startCodeReview(env, log, traceId, {
    repository: repo,
    sender,
    pullRequest: pr,
    action: "review",
    reactionPath: `issues/comments/${comment.id}`,
  });
}

export async function handleReviewRequested(
  env: Env,
  log: Logger,
  payload: ReviewRequestedPayload,
  traceId: string
): Promise<HandlerResult> {
  const { pull_request: pr, repository: repo, requested_reviewer, sender } = payload;

  if (!isReviewRequestLogin(requested_reviewer?.login, reviewRequestLogins(env))) {
    log.debug("handler.review_not_for_bot", {
      trace_id: traceId,
      requested_reviewer: requested_reviewer?.login,
    });
    return { outcome: "skipped", skip_reason: "review_not_for_bot" };
  }

  return startCodeReview(env, log, traceId, {
    repository: repo,
    sender,
    pullRequest: pr,
    action: "review",
    reactionPath: `issues/${pr.number}`,
  });
}

/**
 * Starts an automated review of a pull request that was opened, pushed to, or marked ready for
 * review. The review settings decide which of those events review, for drafts too; see
 * `autoReviewSkip`.
 */
export async function handlePullRequestAutoReview(
  env: Env,
  log: Logger,
  payload: PullRequestOpenedPayload | PullRequestUpdatedPayload,
  traceId: string
): Promise<HandlerResult> {
  const { pull_request: pr, repository: repo, sender } = payload;
  return startCodeReview(env, log, traceId, {
    repository: repo,
    sender,
    pullRequest: pr,
    action: "auto_review",
    reactionPath: `issues/${pr.number}`,
    autoReview: { event: payload.action, draft: pr.draft, headRef: pr.head.ref },
  });
}

export const MERGE_QUEUE_SKIPPED_DESCRIPTION = "Skipped: merge queue branch";

/**
 * Passes the `open-inspect/review` check on a merge queue commit whose branch matches a skipped
 * branch pattern, so a branch protection rule that requires the check does not stall the queue.
 * The pull requests in the group were reviewed on their own heads.
 */
export async function handleMergeGroupChecksRequested(
  env: Env,
  log: Logger,
  payload: MergeGroupChecksRequestedPayload,
  traceId: string
): Promise<HandlerResult> {
  const { merge_group: group, repository: repo } = payload;
  const repoFullName = `${repo.owner.login}/${repo.name}`.toLowerCase();
  // A fail-closed config would read as a disabled repository and drop the status for good, while
  // a required check waits on it; throw instead so the delivery can be retried.
  const config = await getGitHubConfig(env, repoFullName, log, { throwOnLookupFailure: true });
  if (config.enabledRepos !== null && !config.enabledRepos.includes(repoFullName)) {
    log.debug("handler.repo_not_enabled", { trace_id: traceId, repo: repoFullName });
    return { outcome: "skipped", skip_reason: "repo_not_enabled" };
  }
  const pattern = matchGitHubReviewSkippedBranch(
    group.head_ref,
    config.reviews.skippedBranchPatterns
  );
  if (pattern === null) {
    return { outcome: "skipped", skip_reason: "branch_not_skipped" };
  }

  const userAgent = resolveAppName(env);
  const token = await generateInstallationToken({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    installationId: env.GITHUB_APP_INSTALLATION_ID,
    userAgent,
  });
  const status = await postCommitStatus(
    token,
    {
      repositoryPath: encodeRepositoryPathSegments({
        repoOwner: repo.owner.login,
        repoName: repo.name,
      }),
      sha: group.head_sha,
      state: "success",
      context: GITHUB_REVIEW_STATUS_CONTEXT,
      description: MERGE_QUEUE_SKIPPED_DESCRIPTION,
    },
    userAgent
  );
  const meta = { trace_id: traceId, repo: repoFullName, head_sha: group.head_sha, pattern };
  if (status === null || status < 200 || status >= 300) {
    log.warn("review_status.merge_queue_skip_failed", { ...meta, status });
    // A server error, rate limit or lost request is worth a redelivery; a refusal is not.
    if (status === null || status === 429 || status >= 500) {
      throw new Error(`Merge queue skip status failed: ${status ?? "no response"}`);
    }
    return { outcome: "skipped", skip_reason: "status_write_refused" };
  }
  log.info("review_status.merge_queue_skipped", meta);
  return { outcome: "skipped", skip_reason: "merge_queue_branch_skipped" };
}

export async function handleIssueComment(
  env: Env,
  log: Logger,
  payload: IssueCommentPayload,
  traceId: string
): Promise<HandlerResult> {
  const { issue, comment, repository: repo, sender } = payload;

  if (!issue.pull_request) {
    log.debug("handler.not_a_pr", { trace_id: traceId, issue_number: issue.number });
    return { outcome: "skipped", skip_reason: "not_a_pr" };
  }

  const reviewCommand = isReviewCommand(comment.body, env.GITHUB_BOT_USERNAME);
  if (!reviewCommand && !containsBotMention(comment.body, env.GITHUB_BOT_USERNAME)) {
    log.debug("handler.no_mention", {
      trace_id: traceId,
      issue_number: issue.number,
      sender: sender.login,
    });
    return { outcome: "skipped", skip_reason: "no_mention" };
  }

  if (isBotLogin(sender.login, env.GITHUB_BOT_USERNAME)) {
    log.debug("handler.self_comment_ignored", { trace_id: traceId });
    return { outcome: "skipped", skip_reason: "self_comment" };
  }

  if (reviewCommand) {
    return handleReviewCommand(env, log, payload, traceId);
  }

  const inlineFlags = parseInlinePromptFlags(
    stripBotMention(comment.body, env.GITHUB_BOT_USERNAME)
  );
  return startSession(env, log, traceId, {
    repository: repo,
    sender,
    pullNumber: issue.number,
    title: `GitHub: PR #${issue.number} comment`,
    action: "comment",
    reactionPath: `issues/comments/${comment.id}`,
    inlineFlags,
    buildPrompt: (config) =>
      buildCommentActionPrompt({
        owner: repo.owner.login,
        repo: repo.name,
        number: issue.number,
        title: issue.title,
        commentBody: inlineFlags.ok ? inlineFlags.text : "",
        commenter: sender.login,
        isPublic: !repo.private,
        commentActionInstructions: config.commentActionInstructions,
      }),
  });
}

export async function handleReviewComment(
  env: Env,
  log: Logger,
  payload: ReviewCommentPayload,
  traceId: string
): Promise<HandlerResult> {
  const { pull_request: pr, comment, repository: repo, sender } = payload;

  if (!containsBotMention(comment.body, env.GITHUB_BOT_USERNAME)) {
    log.debug("handler.no_mention", {
      trace_id: traceId,
      pull_number: pr.number,
      sender: sender.login,
    });
    return { outcome: "skipped", skip_reason: "no_mention" };
  }

  if (isBotLogin(sender.login, env.GITHUB_BOT_USERNAME)) {
    log.debug("handler.self_comment_ignored", { trace_id: traceId });
    return { outcome: "skipped", skip_reason: "self_comment" };
  }

  const inlineFlags = parseInlinePromptFlags(
    stripBotMention(comment.body, env.GITHUB_BOT_USERNAME)
  );
  return startSession(env, log, traceId, {
    repository: repo,
    sender,
    pullNumber: pr.number,
    title: `GitHub: PR #${pr.number} review comment`,
    action: "review_comment",
    reactionPath: `pulls/comments/${comment.id}`,
    inlineFlags,
    buildPrompt: (config) =>
      buildCommentActionPrompt({
        owner: repo.owner.login,
        repo: repo.name,
        number: pr.number,
        title: pr.title,
        base: pr.base.ref,
        head: pr.head.ref,
        commentBody: inlineFlags.ok ? inlineFlags.text : "",
        commenter: sender.login,
        isPublic: !repo.private,
        filePath: comment.path,
        diffHunk: comment.diff_hunk,
        commentId: comment.in_reply_to_id ?? comment.id,
        commentActionInstructions: config.commentActionInstructions,
      }),
  });
}
