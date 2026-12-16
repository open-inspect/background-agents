import { describe, expect, it } from "vitest";
import { normalizePullRequestSignal, pullRequestSignalSchema } from "./pull-request-signal";

const repository = { id: 9001, name: "my-app", owner: { login: "acme-org" } };
const RECEIVED_AT_MS = 1_700_000_000_000;

function checkSuite(overrides: Record<string, unknown> = {}, action = "completed") {
  return {
    action,
    repository,
    check_suite: {
      id: 77,
      status: "completed",
      conclusion: "success",
      head_sha: "sha1",
      updated_at: "2026-12-01T00:00:00Z",
      pull_requests: [{ number: 42 }],
      ...overrides,
    },
  };
}

describe("normalizePullRequestSignal", () => {
  it("maps a completed check suite to passed or failed", () => {
    const passed = normalizePullRequestSignal("check_suite", checkSuite(), RECEIVED_AT_MS);
    expect(passed).toMatchObject({
      repositoryId: 9001,
      headSha: "sha1",
      prNumbers: [42],
      ci: { suiteKey: "suite:77", state: "passed" },
      eventAtMs: Date.parse("2026-12-01T00:00:00Z"),
    });
    expect(pullRequestSignalSchema.safeParse(passed).success).toBe(true);

    for (const conclusion of ["failure", "timed_out", "cancelled", "action_required"]) {
      const failed = normalizePullRequestSignal(
        "check_suite",
        checkSuite({ conclusion }),
        RECEIVED_AT_MS
      );
      expect(failed?.ci?.state).toBe("failed");
    }
    for (const conclusion of ["neutral", "skipped"]) {
      const ok = normalizePullRequestSignal(
        "check_suite",
        checkSuite({ conclusion }),
        RECEIVED_AT_MS
      );
      expect(ok?.ci?.state).toBe("passed");
    }
  });

  it("maps requested check suites to running and falls back to receipt time", () => {
    const signal = normalizePullRequestSignal(
      "check_suite",
      checkSuite({ conclusion: null, updated_at: null }, "requested"),
      RECEIVED_AT_MS
    );
    expect(signal?.ci?.state).toBe("running");
    expect(signal?.eventAtMs).toBe(RECEIVED_AT_MS);
  });

  it("drops a completed suite without a conclusion", () => {
    expect(
      normalizePullRequestSignal("check_suite", checkSuite({ conclusion: null }), RECEIVED_AT_MS)
    ).toBeNull();
  });

  it("drops fork pull requests from pull_requests[]", () => {
    const signal = normalizePullRequestSignal(
      "check_suite",
      checkSuite({
        pull_requests: [
          { number: 1, head: { repo: { id: 1 } }, base: { repo: { id: 9001 } } },
          { number: 2, head: { repo: { id: 9001 } }, base: { repo: { id: 9001 } } },
        ],
      }),
      RECEIVED_AT_MS
    );
    expect(signal?.prNumbers).toEqual([2]);
  });

  it("keys workflow runs by their check suite so both events share a suite", () => {
    const run = {
      action: "in_progress",
      repository,
      workflow_run: {
        id: 5,
        check_suite_id: 77,
        head_sha: "sha1",
        conclusion: null,
        pull_requests: [],
      },
    };
    const signal = normalizePullRequestSignal("workflow_run", run, RECEIVED_AT_MS);
    expect(signal).toMatchObject({ ci: { suiteKey: "suite:77", state: "running" }, prNumbers: [] });
    const withoutSuite = {
      ...run,
      workflow_run: { ...run.workflow_run, check_suite_id: undefined },
    };
    expect(
      normalizePullRequestSignal("workflow_run", withoutSuite, RECEIVED_AT_MS)?.ci?.suiteKey
    ).toBe("suite:run:5");
  });

  it("normalizes submitted and dismissed reviews", () => {
    const review = (action: string, state: string) => ({
      action,
      repository,
      pull_request: { number: 42, head: { sha: "sha1" } },
      review: {
        id: 3,
        state,
        submitted_at: "2026-12-01T00:00:00Z",
        user: { login: "Alice" },
      },
    });
    expect(
      normalizePullRequestSignal("pull_request_review", review("submitted", "APPROVED"), 0)
    ).toMatchObject({
      prNumbers: [42],
      headSha: "sha1",
      review: { reviewId: 3, reviewer: "alice", state: "approved" },
    });
    expect(
      normalizePullRequestSignal("pull_request_review", review("submitted", "CHANGES_REQUESTED"), 0)
        ?.review?.state
    ).toBe("changes_requested");
    expect(
      normalizePullRequestSignal("pull_request_review", review("dismissed", "dismissed"), 0)?.review
        ?.state
    ).toBe("dismissed");
    expect(
      normalizePullRequestSignal("pull_request_review", review("submitted", "pending"), 0)
    ).toBeNull();
  });

  it("ignores other events and malformed payloads", () => {
    expect(normalizePullRequestSignal("issues", {}, 0)).toBeNull();
    expect(normalizePullRequestSignal("check_suite", { action: "completed" }, 0)).toBeNull();
    expect(
      normalizePullRequestSignal("check_suite", checkSuite({}, "created"), RECEIVED_AT_MS)
    ).toBeNull();
  });
});
