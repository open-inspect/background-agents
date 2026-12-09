/**
 * Pure aggregation of CI and review signals for one pull request. The store
 * persists the maps these functions return; nothing here touches storage.
 */

import type {
  PullRequestCiState,
  PullRequestReviewState,
} from "@open-inspect/shared/types/artifacts";

export interface CiSuiteEntry {
  state: PullRequestCiState;
  at: number;
}

export interface CiSignalState {
  headSha: string | null;
  suites: Record<string, CiSuiteEntry>;
}

export interface ReviewEntry {
  id: number;
  state: "approved" | "changes_requested";
  at: number;
}

export type ReviewsByReviewer = Record<string, ReviewEntry>;

/** Any failed suite fails the PR; otherwise any running suite means running. */
export function aggregateCiState(suites: Record<string, CiSuiteEntry>): PullRequestCiState | null {
  const states = Object.values(suites).map((suite) => suite.state);
  if (states.length === 0) return null;
  if (states.includes("failed")) return "failed";
  if (states.includes("running")) return "running";
  return "passed";
}

/**
 * Apply one suite result. A result for a head other than the PR's current one
 * is stale and ignored (`currentHeadSha` null means the head is unknown, so
 * the signal's head wins). A result for a new head replaces the old head's
 * suites. Within a suite the newer event wins, so a re-run can move failed
 * back to running while a late duplicate cannot.
 */
export function applyCiSignal(
  current: CiSignalState,
  currentHeadSha: string | null,
  signal: { headSha: string; suiteKey: string; state: PullRequestCiState; eventAtMs: number }
): { next: CiSignalState; ignored: boolean } {
  if (currentHeadSha !== null && signal.headSha !== currentHeadSha) {
    return { next: current, ignored: true };
  }
  const base: CiSignalState =
    current.headSha === signal.headSha ? current : { headSha: signal.headSha, suites: {} };
  const existing = base.suites[signal.suiteKey];
  if (existing && existing.at > signal.eventAtMs) return { next: base, ignored: true };
  return {
    next: {
      headSha: base.headSha,
      suites: { ...base.suites, [signal.suiteKey]: { state: signal.state, at: signal.eventAtMs } },
    },
    ignored: false,
  };
}

/** Any outstanding change request blocks; otherwise any approval approves. */
export function aggregateReviewState(reviews: ReviewsByReviewer): PullRequestReviewState | null {
  const states = Object.values(reviews).map((review) => review.state);
  if (states.includes("changes_requested")) return "changes_requested";
  return states.includes("approved") ? "approved" : null;
}

/**
 * Keep the latest approval or change request per reviewer. A comment-only
 * review does not replace either (GitHub's own rule). A dismissal removes the
 * reviewer's entry only when it dismisses the review currently held.
 */
export function applyReviewSignal(
  current: ReviewsByReviewer,
  signal: {
    reviewer: string;
    reviewId: number;
    state: "approved" | "changes_requested" | "commented" | "dismissed";
    eventAtMs: number;
  }
): ReviewsByReviewer {
  const existing = current[signal.reviewer];
  if (signal.state === "commented") return current;
  if (signal.state === "dismissed") {
    if (!existing || existing.id !== signal.reviewId) return current;
    const { [signal.reviewer]: _removed, ...rest } = current;
    return rest;
  }
  if (existing && existing.at > signal.eventAtMs) return current;
  return {
    ...current,
    [signal.reviewer]: { id: signal.reviewId, state: signal.state, at: signal.eventAtMs },
  };
}
