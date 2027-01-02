import { buildGitHubCommandCondition, type TriggerCondition } from "@open-inspect/shared/triggers";
import { describe, expect, it, vi } from "vitest";
import { listAutomationCommands, opensWithCommand } from "./automation-command";

function match(conditions: TriggerCondition[] | string | null) {
  return {
    automation: {
      trigger_type: "github_event",
      event_type: "issue_comment.created",
      trigger_config:
        conditions === null || typeof conditions === "string"
          ? conditions
          : JSON.stringify({ conditions }),
    },
  };
}

describe("opensWithCommand", () => {
  const commands = ["/custom-review", "/triage"];

  it.each([
    "/custom-review",
    "/custom-review focus on auth",
    "/triage\r\nand the rest",
    "\n/triage\nand the rest",
    "  \r\n\n/triage",
  ])("is true for %j", (body) => {
    expect(opensWithCommand(body, commands)).toBe(true);
  });

  it.each([
    "/custom-reviewer",
    "/Custom-Review",
    "  /triage",
    "\n  /triage\nand the rest",
    "please run /custom-review",
    "Handle the null case.\n/custom-review",
    "",
  ])("is false for %j", (body) => {
    expect(opensWithCommand(body, commands)).toBe(false);
  });

  it("is false when the repository has no command", () => {
    expect(opensWithCommand("/custom-review", [])).toBe(false);
  });

  it("agrees with the automation's own condition on leading whitespace", () => {
    const { pattern, flags } = buildGitHubCommandCondition("/triage").value;
    const startsAutomation = (body: string) => new RegExp(pattern, flags).test(body);

    for (const body of [
      "/triage",
      "\n/triage",
      "  \r\n/triage now",
      "\r/triage",
      "\u2028/triage",
      " \u2029\n/triage",
      "  /triage",
      "\t/triage",
      "\u2028 /triage",
    ]) {
      expect(opensWithCommand(body, ["/triage"]), JSON.stringify(body)).toBe(
        startsAutomation(body)
      );
    }
  });
});

describe("listAutomationCommands", () => {
  it("reads the command of each command automation on the repository, by its id", async () => {
    const source = {
      getGitHubAutomationsForEvent: vi.fn(async () => [
        match([buildGitHubCommandCondition("/custom-review")]),
        match([
          { type: "comment_target", operator: "eq", value: "pull_request" },
          buildGitHubCommandCondition("/triage"),
        ]),
      ]),
    };

    await expect(listAutomationCommands(source, "99")).resolves.toEqual([
      "/custom-review",
      "/triage",
    ]);
    expect(source.getGitHubAutomationsForEvent).toHaveBeenCalledWith(99, "issue_comment.created");
  });

  it("leaves out comment automations with no command, and ones whose trigger cannot be read", async () => {
    const source = {
      getGitHubAutomationsForEvent: vi.fn(async () => [
        match([{ type: "text_match", operator: "contains", value: { pattern: "deploy" } }]),
        match([]),
        match(null),
        match("{not json"),
      ]),
    };

    await expect(listAutomationCommands(source, "99")).resolves.toEqual([]);
  });

  it("finds no command for a repository id that is not a number", async () => {
    const source = { getGitHubAutomationsForEvent: vi.fn(async () => []) };

    await expect(listAutomationCommands(source, "not-a-number")).resolves.toEqual([]);
    expect(source.getGitHubAutomationsForEvent).not.toHaveBeenCalled();
  });
});
