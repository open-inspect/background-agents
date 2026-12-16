import { describe, expect, it } from "vitest";
import {
  aggregateCiState,
  aggregateReviewState,
  applyCiSignal,
  applyReviewSignal,
  type CiSignalState,
  type ReviewsByReviewer,
} from "./pull-request-signal-state";

const EMPTY_CI: CiSignalState = { headSha: null, suites: {} };

function ci(
  state: CiSignalState,
  head: string | null,
  suiteKey: string,
  ciState: "running" | "passed" | "failed",
  eventAtMs: number,
  signalHead = "sha1"
) {
  return applyCiSignal(state, head, { headSha: signalHead, suiteKey, state: ciState, eventAtMs })
    .next;
}

describe("CI aggregation", () => {
  it("one passing suite does not mask a running one", () => {
    let state = ci(EMPTY_CI, "sha1", "a", "running", 1);
    state = ci(state, "sha1", "b", "running", 2);
    state = ci(state, "sha1", "a", "passed", 3);
    expect(aggregateCiState(state.suites)).toBe("running");
    state = ci(state, "sha1", "b", "passed", 4);
    expect(aggregateCiState(state.suites)).toBe("passed");
  });

  it("any failed suite fails the PR even while others run", () => {
    let state = ci(EMPTY_CI, "sha1", "a", "running", 1);
    state = ci(state, "sha1", "b", "failed", 2);
    expect(aggregateCiState(state.suites)).toBe("failed");
  });

  it("ignores a result for a head that is not the PR's current head", () => {
    const fresh = ci(EMPTY_CI, "sha2", "a", "running", 1, "sha2");
    const result = applyCiSignal(fresh, "sha2", {
      headSha: "sha1",
      suiteKey: "a",
      state: "failed",
      eventAtMs: 5,
    });
    expect(result.ignored).toBe(true);
    expect(aggregateCiState(result.next.suites)).toBe("running");
  });

  it("replaces the old head's suites when a new head reports", () => {
    let state = ci(EMPTY_CI, "sha1", "a", "failed", 1);
    state = ci(state, "sha2", "b", "running", 2, "sha2");
    expect(state.headSha).toBe("sha2");
    expect(Object.keys(state.suites)).toEqual(["b"]);
    expect(aggregateCiState(state.suites)).toBe("running");
  });

  it("takes the signal's head when the PR's head is unknown", () => {
    const state = ci(EMPTY_CI, null, "a", "running", 1);
    expect(state.headSha).toBe("sha1");
  });

  it("lets a re-run move a suite back to running but rejects late duplicates", () => {
    let state = ci(EMPTY_CI, "sha1", "a", "failed", 10);
    state = ci(state, "sha1", "a", "running", 20);
    expect(aggregateCiState(state.suites)).toBe("running");
    state = ci(state, "sha1", "a", "failed", 10);
    expect(aggregateCiState(state.suites)).toBe("running");
  });

  it("has no state without suites", () => {
    expect(aggregateCiState({})).toBeNull();
  });
});

describe("review aggregation", () => {
  const review = (
    current: ReviewsByReviewer,
    reviewer: string,
    state: "approved" | "changes_requested" | "commented" | "dismissed",
    eventAtMs: number,
    reviewId = eventAtMs
  ) => applyReviewSignal(current, { reviewer, reviewId, state, eventAtMs });

  it("keeps the latest review per reviewer", () => {
    let state = review({}, "alice", "changes_requested", 1);
    expect(aggregateReviewState(state)).toBe("changes_requested");
    state = review(state, "alice", "approved", 2);
    expect(aggregateReviewState(state)).toBe("approved");
  });

  it("another reviewer's change request outweighs an approval", () => {
    let state = review({}, "alice", "approved", 1);
    state = review(state, "bob", "changes_requested", 2);
    expect(aggregateReviewState(state)).toBe("changes_requested");
  });

  it("ignores out-of-order older reviews", () => {
    let state = review({}, "alice", "approved", 5);
    state = review(state, "alice", "changes_requested", 3);
    expect(aggregateReviewState(state)).toBe("approved");
  });

  it("a comment-only review does not replace an approval", () => {
    let state = review({}, "alice", "approved", 1);
    state = review(state, "alice", "commented", 2);
    expect(aggregateReviewState(state)).toBe("approved");
  });

  it("dismissal removes the dismissed review only", () => {
    let state = review({}, "alice", "changes_requested", 1, 100);
    state = review(state, "alice", "dismissed", 2, 99);
    expect(aggregateReviewState(state)).toBe("changes_requested");
    state = review(state, "alice", "dismissed", 3, 100);
    expect(aggregateReviewState(state)).toBeNull();
  });

  it("dismissing one reviewer leaves the others", () => {
    let state = review({}, "alice", "changes_requested", 1, 100);
    state = review(state, "bob", "approved", 2, 101);
    state = review(state, "alice", "dismissed", 3, 100);
    expect(aggregateReviewState(state)).toBe("approved");
  });
});
