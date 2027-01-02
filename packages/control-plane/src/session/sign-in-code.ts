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
const SIGN_IN_CODE = /^(?:4(?:\/|%2F)\S{10,}|https?:\/\/\S+[?&]code=\S+)$/i;
const MAX_SIGN_IN_CODE_CHARS = 4096;

export function looksLikeSignInCode(text: string): boolean {
  const code = text.trim();
  return code.length <= MAX_SIGN_IN_CODE_CHARS && SIGN_IN_CODE.test(code);
}
