import { describe, expect, it } from "vitest";
import { looksLikeSignInCode } from "./sign-in-code";

describe("looksLikeSignInCode", () => {
  it.each([
    "4/0AfakeAuthorizationCode123",
    "  4/0AfakeAuthorizationCode123\n",
    "4%2F0AfakeAuthorizationCode123",
    "https://antigravity.google/oauth-callback?state=s&code=4%2F0AfakeAuthorizationCode123",
  ])("takes %j for a code", (text) => {
    expect(looksLikeSignInCode(text)).toBe(true);
  });

  it.each([
    "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    "https://github.com/acme/widgets/pull/42",
    "packages/control-plane/src/session/message-queue.ts",
    "4/0A",
    "4/0AfakeAuthorizationCode123 is my code",
    `4/${"a".repeat(5000)}`,
    "",
  ])("leaves %j to the model", (text) => {
    expect(looksLikeSignInCode(text)).toBe(false);
  });
});
