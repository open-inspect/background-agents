import { describe, expect, it, vi } from "vitest";
import type { SessionRow } from "../../session/types";
import { SandboxLaunchContext, type SlackAskUserLookup } from "./launch-context";

function contextWith(lookup?: SlackAskUserLookup) {
  const warn = vi.fn();
  return {
    warn,
    context: new SandboxLaunchContext({
      sessionContext: {} as never,
      provider: { name: "modal", capabilities: { supportsSandboxTimeout: true } },
      config: { model: "m", slackAskUserLookup: lookup },
      getLogger: () => ({ warn }) as never,
    }),
  };
}

const session = {} as SessionRow;

describe("resolveAgentAskUserEnabled", () => {
  it("is off without a lookup", async () => {
    expect(await contextWith().context.resolveAgentAskUserEnabled(session)).toBe(false);
  });

  it.each([true, false])("follows the lookup (%s)", async (enabled) => {
    const { context } = contextWith({ isEnabledForSession: async () => enabled });
    expect(await context.resolveAgentAskUserEnabled(session)).toBe(enabled);
  });

  it("treats a failing lookup as off", async () => {
    const { context, warn } = contextWith({
      isEnabledForSession: async () => {
        throw new Error("D1 down");
      },
    });
    expect(await context.resolveAgentAskUserEnabled(session)).toBe(false);
    expect(warn).toHaveBeenCalled();
  });
});
