import { describe, expect, it } from "vitest";
import { newCard, reduceCard, type CardState } from "./state";

const NOW = 1_000_000;

function card(overrides: Partial<CardState> = {}): CardState {
  return {
    ...newCard({
      sessionId: "session-1",
      channel: "C123",
      threadTs: "111.222",
      cardTs: "222.333",
      requesterSlackId: "U123",
      repoFullName: "acme/app",
      contextLines: [],
      messageId: "msg-1",
      now: NOW,
    }),
    ...overrides,
  };
}

const PR = {
  number: 42,
  url: "https://github.com/acme/app/pull/42",
  repo: "acme/app",
  title: "Fix it",
  lifecycle: "open" as const,
  isDraft: false,
};

describe("reduceCard: turns", () => {
  it("starts queued with the launch message open", () => {
    expect(card()).toMatchObject({ state: "queued", openTurns: ["msg-1"] });
  });

  it("restarts a finished card when a follow-up is accepted", () => {
    const done = card({ state: "done", openTurns: [], stopRequestedBy: "U9" });
    const next = reduceCard(done, { type: "turn_accepted", messageId: "msg-2" }, NOW + 5);
    expect(next).toMatchObject({ state: "queued", openTurns: ["msg-2"], stateAt: NOW + 5 });
    expect(next.stopRequestedBy).toBeUndefined();
  });

  it("does not restart a card that is still working when another prompt queues", () => {
    const working = card({ state: "working" });
    const next = reduceCard(working, { type: "turn_accepted", messageId: "msg-2" }, NOW + 5);
    expect(next).toMatchObject({ state: "working", openTurns: ["msg-1", "msg-2"], stateAt: NOW });
  });

  it("is done only when the last open turn completes", () => {
    const two = card({ state: "working", openTurns: ["msg-1", "msg-2"] });
    const first = reduceCard(
      two,
      { type: "turn_completed", messageId: "msg-1", success: true },
      NOW
    );
    expect(first).toMatchObject({ state: "working", openTurns: ["msg-2"] });
    const second = reduceCard(
      first,
      { type: "turn_completed", messageId: "msg-2", success: true },
      NOW
    );
    expect(second.state).toBe("done");
  });

  it("is failed when the last turn fails", () => {
    const next = reduceCard(
      card(),
      { type: "turn_completed", messageId: "msg-1", success: false },
      NOW
    );
    expect(next.state).toBe("failed");
  });

  it("ignores a completion for a message the card never opened while another runs", () => {
    const working = card({ state: "working" });
    expect(
      reduceCard(working, { type: "turn_completed", messageId: "other", success: true }, NOW)
    ).toEqual({ ...working, completedEarly: ["other"] });
  });

  it("never changes a finished card for a duplicate completion", () => {
    const failed = card({ state: "failed", openTurns: [] });
    expect(
      reduceCard(failed, { type: "turn_completed", messageId: "msg-1", success: true }, NOW)
    ).toEqual({ ...failed, completedEarly: ["msg-1"] });
  });

  it("settles a stale running card with nothing open on a completion it never saw", () => {
    const stale = card({ state: "working", openTurns: [] });
    expect(
      reduceCard(stale, { type: "turn_completed", messageId: "x", success: true }, NOW).state
    ).toBe("done");
  });
});

describe("reduceCard: stop", () => {
  const requested = (c: CardState) => reduceCard(c, { type: "stop_requested", by: "U9" }, NOW + 1);

  it("only notes the request: the turn's own completion is the outcome", () => {
    const next = requested(card());
    expect(next).toMatchObject({ state: "queued", openTurns: ["msg-1"], stopRequestedBy: "U9" });
    expect(requested(next)).toBe(next);
  });

  it("ignores a request when nothing is running", () => {
    const done = card({ state: "done", openTurns: [] });
    expect(requested(done)).toBe(done);
  });

  it("settles as stopped when the turn ends with the stop failure, keeping who asked", () => {
    const next = reduceCard(
      requested(card()),
      { type: "turn_stopped", messageId: "msg-1" },
      NOW + 2
    );
    expect(next).toMatchObject({ state: "stopped", openTurns: [], stopRequestedBy: "U9" });
  });

  it("settles as done when the turn finished before the stop took effect, dropping the request", () => {
    const next = reduceCard(
      requested(card()),
      { type: "turn_completed", messageId: "msg-1", success: true },
      NOW + 2
    );
    expect(next.state).toBe("done");
    expect(next.stopRequestedBy).toBeUndefined();
  });

  it("stops without a requester when the stop was made elsewhere", () => {
    const next = reduceCard(card(), { type: "turn_stopped", messageId: "msg-1" }, NOW + 1);
    expect(next).toMatchObject({ state: "stopped", openTurns: [] });
    expect(next.stopRequestedBy).toBeUndefined();
  });

  it("keeps running when a follow-up is queued behind the stopped turn", () => {
    const two = card({ state: "working", openTurns: ["msg-1", "msg-2"], stopRequestedBy: "U9" });
    const next = reduceCard(two, { type: "turn_stopped", messageId: "msg-1" }, NOW);
    expect(next).toMatchObject({ state: "working", openTurns: ["msg-2"] });
    expect(next.stopRequestedBy).toBeUndefined();
  });

  it("ignores a duplicate completion once settled", () => {
    const stopped = reduceCard(card(), { type: "turn_stopped", messageId: "msg-1" }, NOW);
    expect(reduceCard(stopped, { type: "turn_stopped", messageId: "msg-1" }, NOW)).toMatchObject({
      state: "stopped",
      openTurns: [],
    });
    expect(
      reduceCard(stopped, { type: "turn_completed", messageId: "msg-1", success: false }, NOW)
    ).toMatchObject({ state: "stopped", openTurns: [] });
  });
});

describe("reduceCard: pull requests", () => {
  it("adds a row and keeps the title a later snapshot does not carry", () => {
    const opened = reduceCard(card(), { type: "pull_request", pullRequest: PR }, NOW);
    const { title: _title, ...untitled } = PR;
    const merged = reduceCard(
      opened,
      { type: "pull_request", pullRequest: { ...untitled, lifecycle: "merged" } },
      NOW + 1
    );
    expect(merged.prs[PR.url]).toMatchObject({ lifecycle: "merged", title: "Fix it", seenAt: NOW });
  });

  it("returns the same card for a snapshot that changes nothing", () => {
    const opened = reduceCard(card(), { type: "pull_request", pullRequest: PR }, NOW);
    expect(reduceCard(opened, { type: "pull_request", pullRequest: PR }, NOW + 5)).toBe(opened);
    const { title: _title, ...untitled } = PR;
    expect(reduceCard(opened, { type: "pull_request", pullRequest: untitled }, NOW + 5)).toBe(
      opened
    );
  });

  it("takes a lifecycle change whatever its timestamp: snapshots are not ordered here", () => {
    const closed = reduceCard(
      card(),
      { type: "pull_request", pullRequest: { ...PR, lifecycle: "closed" } },
      NOW
    );
    const reopened = reduceCard(closed, { type: "pull_request", pullRequest: PR }, NOW - 1_000_000);
    expect(reopened.prs[PR.url].lifecycle).toBe("open");
  });

  it("never reopens a merged pull request", () => {
    const merged = reduceCard(
      card(),
      { type: "pull_request", pullRequest: { ...PR, lifecycle: "merged" } },
      NOW
    );
    expect(reduceCard(merged, { type: "pull_request", pullRequest: PR }, NOW)).toBe(merged);
  });

  it("tracks a bounded number of pull requests, dropping the oldest", () => {
    let next = card();
    for (let i = 1; i <= 22; i++) {
      next = reduceCard(
        next,
        { type: "pull_request", pullRequest: { ...PR, number: i, url: `https://x/pull/${i}` } },
        NOW + i
      );
    }
    expect(Object.keys(next.prs)).toHaveLength(20);
    expect(next.prs["https://x/pull/1"]).toBeUndefined();
    expect(next.prs["https://x/pull/22"]).toBeDefined();
  });
});
