import { describe, expect, it } from "vitest";
import { looksLikeSignInCode } from "./sign-in-code";

describe("looksLikeSignInCode", () => {
  it.each([
    "4/0AfakeAuthorizationCode123",
    "  4/0AfakeAuthorizationCode123\n",
    "\u00854/0AfakeAuthorizationCode123\u001f",
    "\ufeff4/0AfakeAuthorizationCode123\u00a0",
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
    "4/0AfakeAuthorization\u0085Code123",
    "4/0AfakeAuthorization\ufeffCode123",
    "4/0Afa\u212aeAuthorizationCode123",
    "",
  ])("leaves %j to the model", (text) => {
    expect(looksLikeSignInCode(text)).toBe(false);
  });
});
