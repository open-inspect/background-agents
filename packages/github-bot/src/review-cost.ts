import {
  GITHUB_REVIEW_COST_PATH,
  githubReviewCostResponseSchema,
  type GitHubReviewCostRequest,
} from "@open-inspect/shared/types/session-api";
import { signedControlPlaneFetch } from "./internal-auth";
import type { Env } from "./types";

// Host `internal` is the control-plane service binding.
const REVIEW_COST_URL = `https://internal${GITHUB_REVIEW_COST_PATH}`;

/**
 * What a pull request's GitHub bot reviews have cost so far, in US dollars. Sent actorless: the
 * per-PR limit applies whoever triggered the review.
 *
 * Throws when the control plane cannot answer.
 */
export async function fetchPullRequestReviewCostUsd(
  env: Env,
  traceId: string,
  request: GitHubReviewCostRequest
): Promise<number> {
  const response = await signedControlPlaneFetch(env, {
    method: "POST",
    url: REVIEW_COST_URL,
    body: JSON.stringify(request),
    traceId,
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Review cost lookup failed: ${response.status} ${body}`);
  }
  const parsed = githubReviewCostResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Review cost lookup failed: invalid response");
  }
  return parsed.data.totalCostUsd;
}
