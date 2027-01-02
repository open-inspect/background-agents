import { describe, expect, it } from "vitest";
import { toAutofixEnvelope } from "../src/autofix-ingress";
import { isReviewCommand } from "../src/github-mention";

const BOT = "test-bot[bot]";

describe("isReviewCommand", () => {
  it.each([
    "/oi-review",
    "  /OI-Review\n",
    "@test-bot[bot] review",
    "@Test-Bot[bot]   Review  ",
    "REVIEW @test-bot[bot]",
    "@test-bot[bot] review\n\n---\n_Posted by an agent_",
    "/oi-review\r\n\r\n---\r\n_Posted by an agent_",
    "/oi-review\n***\nPosted by an agent",
    "/oi-review\n___",
  ])("accepts %j", (body) => {
    expect(isReviewCommand(body, BOT)).toBe(true);
  });

  it.each([
    "review",
    "/oi-review please",
    "please /oi-review",
    "/oi-reviewer",
    "/review",
    "@test-bot[bot] review this please",
    "@test-bot[bot] re-review",
    "@test-bot[bot]",
    "@test-bot[bot]-clone review",
    "@test-bot[bot] review this please\n\n---\n_Posted by an agent_",
    "/oi-review\n\n_Posted by an agent_",
    "/oi-review --- please",
    "---\n/oi-review",
    "review\n\n---\n@test-bot[bot]",
  ])("rejects %j", (body) => {
    expect(isReviewCommand(body, BOT)).toBe(false);
  });

  it("accepts /oi-review without a configured bot login", () => {
    expect(isReviewCommand("/oi-review", undefined)).toBe(true);
    expect(isReviewCommand("@test-bot[bot] review", undefined)).toBe(false);
  });
});

describe("autofix ingress", () => {
  function commentPayload(body: string) {
    return {
      action: "created",
      issue: { number: 42, pull_request: { url: "https://api.github.com/repos/acme/w/pulls/42" } },
      comment: { id: 7, body },
      repository: { id: 99, name: "w", owner: { login: "acme" } },
    };
  }

  it.each(["/oi-review", "@test-bot[bot] review", "/oi-review\n\n---\n_Posted by an agent_"])(
    "leaves the review command %j out",
    (body) => {
      expect(
        toAutofixEnvelope({
          event: "issue_comment",
          payload: commentPayload(body),
          deliveryId: "d1",
          botUsername: BOT,
          receivedAt: new Date(0),
        })
      ).toBeNull();
    }
  );

  it("still queues an ordinary PR comment", () => {
    expect(
      toAutofixEnvelope({
        event: "issue_comment",
        payload: commentPayload("please rename this"),
        deliveryId: "d1",
        botUsername: BOT,
        receivedAt: new Date(0),
      })
    ).toMatchObject({ eventType: "issue_comment", pullRequestNumber: 42 });
  });
});
