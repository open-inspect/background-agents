import { describe, expect, it } from "vitest";
import {
  AUTOMATION_CONTEXT_GUARDRAIL,
  AUTOMATION_INLINE_CONTEXT_GUARDRAIL,
  composeAutomationPrompt,
  composeEventlessAutomationPrompt,
} from "./event-prompt";

describe("composeAutomationPrompt", () => {
  it("appends the event context after the instructions when they have no {{context}}", () => {
    const prompt = composeAutomationPrompt("PR #1 opened", "Review the PR.");

    expect(prompt).toBe(
      `Review the PR.\n---\n\nPR #1 opened\n\n---\n\n${AUTOMATION_CONTEXT_GUARDRAIL}`
    );
  });

  it("places the fenced event context where the instructions put {{context}}", () => {
    const prompt = composeAutomationPrompt(
      "PR #1 opened",
      "Look at this event:\n{{context}}\nThen post a summary."
    );

    expect(prompt).toBe(
      "Look at this event:\n\n---\n\nPR #1 opened\n\n---\n\nThen post a summary.\n\n" +
        AUTOMATION_INLINE_CONTEXT_GUARDRAIL
    );
  });

  it("accepts spaces inside the braces and puts the context only at the first occurrence", () => {
    const prompt = composeAutomationPrompt("ctx", "A {{ context }} B {{context}} C");

    expect(prompt.match(/ctx/g)).toHaveLength(1);
    expect(prompt.startsWith("A \n---\n\nctx\n\n---\n B  C")).toBe(true);
    expect(prompt).not.toContain("{{");
  });

  it("does not read $ patterns in the event context as replacement patterns", () => {
    const prompt = composeAutomationPrompt("cost: $& and $1", "{{context}}");

    expect(prompt).toContain("cost: $& and $1");
  });
});

describe("composeEventlessAutomationPrompt", () => {
  it("drops {{context}} from instructions of runs with no event", () => {
    expect(composeEventlessAutomationPrompt("Do the thing.{{context}}")).toBe("Do the thing.");
  });

  it("leaves instructions without {{context}} unchanged", () => {
    expect(composeEventlessAutomationPrompt("Do the thing.")).toBe("Do the thing.");
  });
});
