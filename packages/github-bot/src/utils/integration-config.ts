import {
  encodeRepositoryPathSegments,
  parseRepositoryFullName,
} from "@open-inspect/shared/types/repositories";
import type { Env } from "../types";
import { signedControlPlaneFetch } from "../internal-auth";
import type { Logger } from "../logger";
import { z } from "zod";
import { DEFAULT_HARNESS, harnessIdSchema, type HarnessId } from "@open-inspect/shared/harnesses";
import {
  GITHUB_REVIEW_DEFAULTS,
  GITHUB_REVIEW_TIMINGS,
  type ResolvedGitHubReviewSettings,
} from "@open-inspect/shared/types/integrations";

export interface ResolvedGitHubConfig {
  model: string;
  harness: HarnessId;
  reasoningEffort: string | null;
  autoReviewOnOpen: boolean;
  enabledRepos: string[] | null;
  allowedTriggerUsers: string[] | null;
  /** Logins allowed on top of write access; consulted only while `allowedTriggerUsers` is null. */
  additionalTriggerUsers: string[];
  codeReviewInstructions: string | null;
  commentActionInstructions: string | null;
  reviews: ResolvedGitHubReviewSettings;
}

const resolvedGitHubConfigResponseSchema = z.object({
  config: z
    .object({
      model: z.string().nullable(),
      // Control planes that predate the harness setting omit it.
      harness: harnessIdSchema.default(DEFAULT_HARNESS),
      reasoningEffort: z.string().nullable(),
      autoReviewOnOpen: z.boolean(),
      enabledRepos: z.array(z.string()).nullable(),
      allowedTriggerUsers: z.array(z.string()).nullable(),
      // Control planes that predate the setting omit it.
      additionalTriggerUsers: z.array(z.string()).default([]),
      codeReviewInstructions: z.string().nullable(),
      commentActionInstructions: z.string().nullable(),
      // Control planes that predate review settings omit them.
      reviews: z
        .object({
          timing: z.enum(GITHUB_REVIEW_TIMINGS),
          costLimitUsd: z.number().positive().nullable(),
          skippedBranchPatterns: z.array(z.string()),
        })
        .default(GITHUB_REVIEW_DEFAULTS),
    })
    .nullable(),
});

const FAIL_CLOSED: Omit<ResolvedGitHubConfig, "model"> = {
  harness: DEFAULT_HARNESS,
  reasoningEffort: null,
  autoReviewOnOpen: false,
  enabledRepos: [],
  allowedTriggerUsers: [],
  additionalTriggerUsers: [],
  codeReviewInstructions: null,
  commentActionInstructions: null,
  reviews: GITHUB_REVIEW_DEFAULTS,
};

/** Thrown instead of failing closed when the caller asks for lookup failures to surface. */
export class GitHubConfigLookupError extends Error {
  constructor(repo: string, reason: string) {
    super(`GitHub config lookup failed for ${repo}: ${reason}`);
    this.name = "GitHubConfigLookupError";
  }
}

export interface GetGitHubConfigOptions {
  /**
   * Throw `GitHubConfigLookupError` when the control plane cannot be reached or answers badly,
   * instead of returning the fail-closed config. For handlers whose skip would be lost for good,
   * so the webhook delivery stays retryable.
   */
  throwOnLookupFailure?: boolean;
}

export async function getGitHubConfig(
  env: Env,
  repo: string,
  log: Logger,
  options: GetGitHubConfigOptions = {}
): Promise<ResolvedGitHubConfig> {
  const lookupFailed = (reason: string): ResolvedGitHubConfig => {
    if (options.throwOnLookupFailure) throw new GitHubConfigLookupError(repo, reason);
    return { ...FAIL_CLOSED, model: env.DEFAULT_MODEL };
  };
  const fallback = options.throwOnLookupFailure ? "throw" : "fail_closed";
  // Owners may be nested namespaces — split on the last slash and encode the
  // owner as a single route segment (see the repo-owner gotcha in AGENTS.md).
  const repository = parseRepositoryFullName(repo);
  if (!repository) {
    log.warn("config.invalid_repo", { repo, fallback: "fail_closed" });
    return { ...FAIL_CLOSED, model: env.DEFAULT_MODEL };
  }
  const url = `https://internal/integration-settings/github/resolved/${encodeRepositoryPathSegments(repository)}`;

  let response: Response;
  try {
    response = await signedControlPlaneFetch(env, { method: "GET", url });
  } catch (err) {
    log.warn("config.fetch_error", {
      repo,
      error: err instanceof Error ? err : new Error(String(err)),
      fallback,
    });
    return lookupFailed("fetch error");
  }

  if (!response.ok) {
    log.warn("config.fetch_failed", {
      repo,
      status: response.status,
      fallback,
    });
    return lookupFailed(`status ${response.status}`);
  }

  let data: z.infer<typeof resolvedGitHubConfigResponseSchema>;
  try {
    const parsed = resolvedGitHubConfigResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      log.warn("config.invalid_response", {
        repo,
        fallback,
      });
      return lookupFailed("invalid response");
    }
    data = parsed.data;
  } catch (err) {
    log.warn("config.invalid_response", {
      repo,
      error: err instanceof Error ? err : new Error(String(err)),
      fallback,
    });
    return lookupFailed("invalid response");
  }

  if (!data.config) {
    return {
      model: env.DEFAULT_MODEL,
      harness: DEFAULT_HARNESS,
      reasoningEffort: null,
      autoReviewOnOpen: true,
      enabledRepos: null,
      allowedTriggerUsers: null,
      additionalTriggerUsers: [],
      codeReviewInstructions: null,
      commentActionInstructions: null,
      reviews: GITHUB_REVIEW_DEFAULTS,
    };
  }

  return {
    model: data.config.model ?? env.DEFAULT_MODEL,
    harness: data.config.harness,
    reasoningEffort: data.config.reasoningEffort,
    autoReviewOnOpen: data.config.autoReviewOnOpen,
    enabledRepos: data.config.enabledRepos,
    allowedTriggerUsers: data.config.allowedTriggerUsers,
    additionalTriggerUsers: data.config.additionalTriggerUsers,
    codeReviewInstructions: data.config.codeReviewInstructions,
    commentActionInstructions: data.config.commentActionInstructions,
    reviews: data.config.reviews,
  };
}
