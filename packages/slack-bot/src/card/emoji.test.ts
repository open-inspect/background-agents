import { describe, expect, it, vi } from "vitest";
import { makeEnv } from "../test-helpers";
import {
  configuredCardEmoji,
  currentCardEmoji,
  fallbackFor,
  loadMissingEmoji,
  markEmojiMissing,
  resolveCardEmoji,
} from "./emoji";

describe("card emoji resolution", () => {
  it("lets the configuration override some roles and ignores undefined ones", () => {
    expect(configuredCardEmoji({ prOpen: "mine", done: undefined })).toMatchObject({
      prOpen: "mine",
      prDraft: "pr-draft",
      done: "white_check_mark",
    });
  });

  it("swaps only the names known to be missing for their standard fallback", () => {
    const configured = configuredCardEmoji({ prOpen: "mine" });
    expect(resolveCardEmoji(configured, new Set())).toEqual(configured);
    expect(resolveCardEmoji(configured, new Set(["mine", "pr-draft"]))).toMatchObject({
      prOpen: "large_green_circle",
      prDraft: "white_circle",
      prMerged: "pr-merged",
      prClosed: "pr-closed",
    });
  });

  it("names the fallback for a role's configured name, and none when it is already standard", () => {
    const configured = configuredCardEmoji(undefined);
    expect(fallbackFor(configured, "pr-merged")).toBe("large_purple_circle");
    expect(fallbackFor(configured, "pr-closed")).toBe("black_circle");
    expect(fallbackFor(configured, "eyes")).toBeUndefined();
    expect(fallbackFor(configured, "unrelated")).toBeUndefined();
  });

  it("remembers a missing name for the workspace, once, with an expiry", async () => {
    const env = makeEnv() as never;
    await expect(loadMissingEmoji(env)).resolves.toEqual(new Set());
    await markEmojiMissing(env, "pr-open");
    await markEmojiMissing(env, "pr-open");
    await markEmojiMissing(env, "pr-draft");

    await expect(loadMissingEmoji(env)).resolves.toEqual(new Set(["pr-open", "pr-draft"]));
    const puts = vi.mocked((env as ReturnType<typeof makeEnv>).SLACK_KV.put).mock.calls;
    expect(puts).toHaveLength(2);
    expect((puts[0][2] as { expirationTtl: number }).expirationTtl).toBe(24 * 60 * 60);
    expect((await currentCardEmoji(env, undefined)).prOpen).toBe("large_green_circle");
    expect((await currentCardEmoji(env, { prOpen: "other" })).prOpen).toBe("other");
  });

  it("treats an unreadable memory as empty", async () => {
    const env = makeEnv();
    await env.SLACK_KV.put("slack-emoji-missing", JSON.stringify({ not: "a list" }));
    await expect(loadMissingEmoji(env as never)).resolves.toEqual(new Set());
  });
});
