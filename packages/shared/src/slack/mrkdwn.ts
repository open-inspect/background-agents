/**
 * Pure sanitizers for Slack `mrkdwn` text supplied by an untrusted source
 * (e.g., an agent inside a sandbox). The control plane composes these into
 * `sanitizeAgentText` before handing text to `chat.postMessage`.
 */

export type MentionPolicy = "allow" | "escape" | "strip";

export interface SanitizeOptions {
  mentionsPolicy: MentionPolicy;
  maxLength: number;
}

export interface SanitizeResult {
  text: string;
  truncated: boolean;
  strippedBroadcasts: boolean;
  mentionsModified: boolean;
}

const TRUNCATION_MARKER = "… (truncated)";

// Sticky heads of `<!broadcast>` and `<@ID>` tokens, matched at one `<` inside a `>`-delimited
// segment. The token continues to the end of the segment, so the head must be followed by
// `|label` or the segment end. See `replaceSegmentTokens`.
const BROADCAST_MENTION_HEAD_RE = /<!(?:channel|here|everyone|subteam\^[A-Za-z0-9]+)(?=\||$)/y;
const USER_MENTION_HEAD_RE = /<@([A-Z0-9]+)(?=\||$)/y;
const LINK_SCHEMES = ["http://", "https://", "mailto:"];

/**
 * Remove Slack broadcast tokens, including labelled forms (`<!here|here>`). Repeats
 * until nothing changes: removing one token can join its neighbours into a new one
 * (`<!<!here>here>` becomes `<!here>` after a single pass).
 */
export function stripBroadcastMentions(text: string): string {
  let current = text;
  for (;;) {
    const next = replaceSegmentTokens(current, BROADCAST_MENTION_HEAD_RE, () => "");
    if (next === current) return current;
    current = next;
  }
}

/**
 * Escape text for literal display inside Slack `mrkdwn`: `&`, `<`, and `>`
 * become entities, which neutralizes every control sequence (broadcast and
 * user mentions, links). For untrusted display *labels* — unlike
 * {@link sanitizeAgentText}, which preserves intentional formatting in prose.
 */
export function escapeMrkdwnText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Rewrite `>`-terminated tokens by scanning each `>`-delimited segment once. `rewrite`
 * gets a segment and returns its replacement (without the `>`), or null to keep it. This
 * stays linear where a regex with an open-ended label rescans the rest of the input from
 * every unclosed prefix, or one pass per token when balanced tokens nest.
 */
function mapSegments(text: string, rewrite: (segment: string) => string | null): string {
  let result = "";
  let start = 0;
  for (let end = text.indexOf(">"); end !== -1; end = text.indexOf(">", start)) {
    const segment = text.slice(start, end);
    result += rewrite(segment) ?? `${segment}>`;
    start = end + 1;
  }
  return result + text.slice(start);
}

/**
 * Replace the leftmost token in each segment whose head (a sticky pattern) matches at a
 * `<`. The label may contain `<`, so `<!here|<x>` is still one token ending at the first `>`.
 */
function replaceSegmentTokens(
  text: string,
  head: RegExp,
  replacement: (match: RegExpExecArray) => string
): string {
  return mapSegments(text, (segment) => {
    for (let at = segment.indexOf("<"); at !== -1; at = segment.indexOf("<", at + 1)) {
      head.lastIndex = at;
      const match = head.exec(segment);
      if (match) return segment.slice(0, at) + replacement(match);
    }
    return null;
  });
}

/**
 * Unwrap the leftmost `<url>` or `<url|label>` token that ends at the end of `segment`
 * (the text between two `>` characters), or return null when there is none. The URL runs
 * from just after a `<` up to the first `|`, whitespace, or end of segment, so every `<`
 * before that terminator shares it and the segment is scanned once.
 */
function unwrapSegmentLink(segment: string): string | null {
  let from = 0;
  // First `<` at or after `from`, kept across fields so no stretch is searched twice.
  let open = segment.indexOf("<");
  while (from <= segment.length) {
    let end = from;
    while (end < segment.length && segment[end] !== "|" && !/\s/.test(segment[end])) end++;
    const hasLabel = segment[end] === "|";
    let start = open;
    if (end < segment.length && !hasLabel) {
      // Whitespace ends every candidate in this field.
      from = end + 1;
      if (start !== -1 && start < from) open = segment.indexOf("<", from);
      continue;
    }
    for (; start !== -1 && start < end; start = segment.indexOf("<", start + 1)) {
      const scheme = LINK_SCHEMES.find((candidate) => segment.startsWith(candidate, start + 1));
      if (scheme && end > start + 1 + scheme.length) {
        return segment.slice(0, start) + segment.slice(start + 1, end);
      }
    }
    open = start;
    if (!hasLabel) return null;
    from = end + 1;
  }
  return null;
}

/** Replace `<url|label>` links with the bare URL, so the label cannot disguise the target. */
export function sanitizeLinks(text: string): string {
  return mapSegments(text, unwrapSegmentLink);
}

export function applyMentionPolicy(text: string, policy: MentionPolicy): string {
  if (policy === "allow") return text;
  if (policy === "escape") {
    return replaceSegmentTokens(text, USER_MENTION_HEAD_RE, (match) => `@${match[1]}`);
  }
  return replaceSegmentTokens(text, USER_MENTION_HEAD_RE, () => "");
}

export function truncateForSlack(
  text: string,
  maxLength: number
): { text: string; truncated: boolean } {
  if (text.length <= maxLength) return { text, truncated: false };
  if (maxLength < TRUNCATION_MARKER.length) {
    return { text: TRUNCATION_MARKER.slice(0, maxLength), truncated: true };
  }
  return {
    text: text.slice(0, maxLength - TRUNCATION_MARKER.length) + TRUNCATION_MARKER,
    truncated: true,
  };
}

export function sanitizeAgentText(text: string, opts: SanitizeOptions): SanitizeResult {
  let current = text;
  let strippedBroadcasts = false;
  let mentionsModified = false;

  // Repeat until nothing changes: each removal can join its neighbours into a new
  // token of another kind (`<!<@U1>here>` becomes `<!here>`, `<@<!here>U1>` becomes
  // `<@U1>`). Every step only shortens the text, so this terminates.
  for (;;) {
    const afterLinks = sanitizeLinks(current);
    const afterMentions = applyMentionPolicy(afterLinks, opts.mentionsPolicy);
    const afterBroadcasts = stripBroadcastMentions(afterMentions);
    mentionsModified ||= afterMentions !== afterLinks;
    strippedBroadcasts ||= afterBroadcasts !== afterMentions;
    if (afterBroadcasts === current) break;
    current = afterBroadcasts;
  }

  const truncated = truncateForSlack(current, opts.maxLength);

  return {
    text: truncated.text,
    truncated: truncated.truncated,
    strippedBroadcasts,
    mentionsModified,
  };
}
