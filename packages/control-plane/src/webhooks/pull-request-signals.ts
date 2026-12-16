/**
 * CI and review signals for session pull requests. Separate from the
 * automation event path: github-bot forwards these to
 * `/internal/github-pr-signal`, and nothing here reaches automation matching.
 *
 * Gate: a signal for a PR without a `session_pull_requests` record does no
 * further work, so repositories full of unrelated PRs cost one indexed lookup.
 */

import type { PullRequestSignal } from "@open-inspect/shared/triggers";
import type { SessionPullRequestRecord } from "../db/session-pull-request-store";
import type { SessionPullRequestStore } from "../db/session-pull-request-store";
import type { PullRequestSnapshot } from "../source-control";

export interface PullRequestSignalDeps {
  store: Pick<SessionPullRequestStore, "findForSignal" | "applySignal">;
  pushSnapshotToSession: (
    sessionId: string,
    artifactId: string,
    snapshot: PullRequestSnapshot
  ) => Promise<void>;
}

export interface PullRequestSignalResult {
  /** Session PRs the signal matched. */
  matched: number;
  /** Matched PRs whose aggregate CI or review state changed and were pushed. */
  updated: number;
}

/** Snapshot carrying the record's lifecycle fields plus the new signal state. */
function signalSnapshot(
  record: SessionPullRequestRecord,
  ciState: PullRequestSnapshot["ciState"],
  reviewState: PullRequestSnapshot["reviewState"]
): PullRequestSnapshot {
  return {
    number: record.prNumber,
    url: record.url,
    lifecycleState: record.lifecycleState,
    isDraft: record.isDraft,
    headBranch: record.headBranch,
    baseBranch: record.baseBranch,
    headSha: record.headSha ?? undefined,
    repoOwner: record.repoOwner,
    repoName: record.repoName,
    repositoryExternalId: record.repositoryExternalId ?? undefined,
    providerCreatedAt: record.providerCreatedAt ?? undefined,
    providerUpdatedAt: record.providerUpdatedAt ?? undefined,
    mergedAt: record.mergedAt ?? undefined,
    closedAt: record.closedAt ?? undefined,
    ciState,
    reviewState,
  };
}

export async function processPullRequestSignal(
  deps: PullRequestSignalDeps,
  signal: PullRequestSignal
): Promise<PullRequestSignalResult> {
  const records = await deps.store.findForSignal(signal);
  let updated = 0;
  for (const record of records) {
    const applied = await deps.store.applySignal(record.artifactId, signal);
    if (!applied?.changed) continue;
    await deps.pushSnapshotToSession(
      record.sessionId,
      record.artifactId,
      signalSnapshot(record, applied.ciState, applied.reviewState)
    );
    updated++;
  }
  return { matched: records.length, updated };
}
