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

// Labels exclude `<` so a run of unclosed prefixes (`<!here|<!here|…`) cannot make each
// start rescan the rest of the input.
const BROADCAST_MENTION_RE = /<!(?:channel|here|everyone|subteam\^[A-Za-z0-9]+)(?:\|[^<>]*)?>/g;
const USER_MENTION_RE = /<@([A-Z0-9]+)(?:\|[^<>]*)?>/g;
const LINK_SCHEMES = ["http://", "https://", "mailto:"];

/**
 * Remove Slack broadcast tokens, including labelled forms (`<!here|here>`). Repeats
 * until nothing changes: removing one token can join its neighbours into a new one
 * (`<!<!here>here>` becomes `<!here>` after a single pass).
 */
export function stripBroadcastMentions(text: string): string {
  let current = text;
  for (;;) {
    const next = current.replace(BROADCAST_MENTION_RE, "");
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
 * Unwrap the leftmost `<url>` or `<url|label>` token that ends at the end of `segment`
 * (the text between two `>` characters), or return null when there is none. The URL runs
 * from just after a `<` up to the first `|`, whitespace, or end of segment, so every `<`
 * before that terminator shares it and the segment is scanned once.
 */
function unwrapSegmentLink(segment: string): string | null {
  let from = 0;
  while (from <= segment.length) {
    let end = from;
    while (end < segment.length && segment[end] !== "|" && !/\s/.test(segment[end])) end++;
    const hasLabel = segment[end] === "|";
    if (end < segment.length && !hasLabel) {
      from = end + 1;
      continue;
    }
    for (let start = segment.indexOf("<", from); start !== -1 && start < end;) {
      const scheme = LINK_SCHEMES.find((candidate) => segment.startsWith(candidate, start + 1));
      if (scheme && end > start + 1 + scheme.length) {
        return segment.slice(0, start) + segment.slice(start + 1, end);
      }
      start = segment.indexOf("<", start + 1);
    }
    if (!hasLabel) return null;
    from = end + 1;
  }
  return null;
}

/** Replace `<url|label>` links with the bare URL, so the label cannot disguise the target. */
export function sanitizeLinks(text: string): string {
  let result = "";
  let start = 0;
  for (let end = text.indexOf(">"); end !== -1; end = text.indexOf(">", start)) {
    const segment = text.slice(start, end);
    result += unwrapSegmentLink(segment) ?? `${segment}>`;
    start = end + 1;
  }
  return result + text.slice(start);
}

export function applyMentionPolicy(text: string, policy: MentionPolicy): string {
  if (policy === "allow") return text;
  if (policy === "escape") return text.replace(USER_MENTION_RE, "@$1");
  return text.replace(USER_MENTION_RE, "");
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
