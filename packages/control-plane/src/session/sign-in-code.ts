/**
 * In-session sign-in codes (Antigravity's Google sign-in).
 *
 * While the harness waits for a code, any message that looks like one is
 * stored and broadcast as {@link SIGN_IN_CODE_PLACEHOLDER}; the code itself is
 * held on the message only until it is sent to the sandbox.
 */

/** What the transcript shows in place of a sign-in code. */
export const SIGN_IN_CODE_PLACEHOLDER = "Sign-in code sent";

// Mirrors `looks_like_code` in sandbox_runtime/harness/antigravity/signin.py:
// a message the harness would redeem as a code is the one kept out of history.
// Google shows a code starting `4/`, or the address bar holds the redirect with it.
// JavaScript and Python disagree on what whitespace is, so the margin class is their union.
const SIGN_IN_CODE =
  // eslint-disable-next-line no-control-regex
  /^[\s\x1c-\x1f\x85\ufeff]*(?:4(?:\/|%2F)[!-~]{10,}|https?:\/\/[!-~]+[?&]code=[!-~]+)[\s\x1c-\x1f\x85\ufeff]*$/i;
const MAX_SIGN_IN_CODE_CHARS = 4096;

export function looksLikeSignInCode(text: string): boolean {
  return text.length <= MAX_SIGN_IN_CODE_CHARS && SIGN_IN_CODE.test(text);
}
