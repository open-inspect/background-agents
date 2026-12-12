/**
 * Which pull request events start an automated review, under the review settings' timing and
 * skipped branches. Requested reviews (a review request, `/oi-review`) never pass through here.
 */

import {
  matchGitHubReviewSkippedBranch,
  type ResolvedGitHubReviewSettings,
} from "@open-inspect/shared/types/integrations";

/** The `pull_request` actions that can start an automated review. */
export const AUTO_REVIEW_EVENTS = ["opened", "synchronize", "ready_for_review"] as const;
export type AutoReviewEvent = (typeof AUTO_REVIEW_EVENTS)[number];

export interface AutoReviewTrigger {
  event: AutoReviewEvent;
  draft: boolean;
  /** The pull request's head branch. */
  headRef: string;
}

export type AutoReviewSkip =
  | { reason: "draft_pr" }
  | { reason: "auto_review_timing" }
  | { reason: "branch_skipped"; pattern: string };

/**
 * Returns why `trigger` does not start an automated review, or null when it does.
 *
 * - `on_open` reviews a non-draft pull request when it is opened.
 * - `every_commit` reviews on open and on every push, drafts included. Marking a draft ready for
 *   review pushes no commit, and its head was already reviewed, so that starts nothing.
 * - `every_commit_when_ready` reviews on open and every push while not a draft, and when a draft
 *   is marked ready for review.
 */
export function autoReviewSkip(
  settings: ResolvedGitHubReviewSettings,
  trigger: AutoReviewTrigger
): AutoReviewSkip | null {
  const { event, draft } = trigger;
  switch (settings.timing) {
    case "on_open":
      if (event !== "opened") return { reason: "auto_review_timing" };
      if (draft) return { reason: "draft_pr" };
      break;
    case "every_commit":
      if (event === "ready_for_review") return { reason: "auto_review_timing" };
      break;
    case "every_commit_when_ready":
      if (draft) return { reason: "draft_pr" };
      break;
  }
  const pattern = matchGitHubReviewSkippedBranch(trigger.headRef, settings.skippedBranchPatterns);
  if (pattern !== null) return { reason: "branch_skipped", pattern };
  return null;
}
