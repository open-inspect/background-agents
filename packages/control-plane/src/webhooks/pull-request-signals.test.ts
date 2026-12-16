import { describe, expect, it, vi } from "vitest";
import type { PullRequestSignal } from "@open-inspect/shared/triggers";
import type { SessionPullRequestRecord } from "../db/session-pull-request-store";
import { processPullRequestSignal } from "./pull-request-signals";

const signal: PullRequestSignal = {
  repositoryId: 9001,
  repoOwner: "acme",
  repoName: "app",
  headSha: "sha1",
  prNumbers: [42],
  eventAtMs: 1,
  ci: { suiteKey: "suite:1", state: "failed" },
};

const record = {
  artifactId: "art-1",
  sessionId: "sess-1",
  prNumber: 42,
  url: "https://github.com/acme/app/pull/42",
  lifecycleState: "open",
  isDraft: false,
  headBranch: "open-inspect/sess-1",
  baseBranch: "main",
  headSha: "sha1",
  repoOwner: "acme",
  repoName: "app",
  repositoryExternalId: "9001",
  providerCreatedAt: null,
  providerUpdatedAt: 5,
  mergedAt: null,
  closedAt: null,
  createdAt: 1,
  updatedAt: 1,
} as SessionPullRequestRecord;

describe("processPullRequestSignal", () => {
  it("does no work for pull requests that are not a session's", async () => {
    const store = { findForSignal: vi.fn().mockResolvedValue([]), applySignal: vi.fn() };
    const pushSnapshotToSession = vi.fn();
    const result = await processPullRequestSignal({ store, pushSnapshotToSession }, signal);
    expect(result).toEqual({ matched: 0, updated: 0 });
    expect(store.applySignal).not.toHaveBeenCalled();
    expect(pushSnapshotToSession).not.toHaveBeenCalled();
  });

  it("pushes a snapshot with the new CI state when the aggregate changed", async () => {
    const store = {
      findForSignal: vi.fn().mockResolvedValue([record]),
      applySignal: vi
        .fn()
        .mockResolvedValue({ ciState: "failed", reviewState: "approved", changed: true }),
    };
    const pushSnapshotToSession = vi.fn().mockResolvedValue(undefined);
    const result = await processPullRequestSignal({ store, pushSnapshotToSession }, signal);
    expect(result).toEqual({ matched: 1, updated: 1 });
    expect(pushSnapshotToSession).toHaveBeenCalledWith(
      "sess-1",
      "art-1",
      expect.objectContaining({
        number: 42,
        headSha: "sha1",
        providerUpdatedAt: 5,
        ciState: "failed",
        reviewState: "approved",
      })
    );
  });

  it("does not push when the aggregate is unchanged", async () => {
    const store = {
      findForSignal: vi.fn().mockResolvedValue([record]),
      applySignal: vi
        .fn()
        .mockResolvedValue({ ciState: "running", reviewState: null, changed: false }),
    };
    const pushSnapshotToSession = vi.fn();
    const result = await processPullRequestSignal({ store, pushSnapshotToSession }, signal);
    expect(result).toEqual({ matched: 1, updated: 0 });
    expect(pushSnapshotToSession).not.toHaveBeenCalled();
  });
});
