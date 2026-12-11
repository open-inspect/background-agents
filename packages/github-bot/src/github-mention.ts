import { escapeRegExp } from "@open-inspect/shared/regex";

function botMentionPattern(botUsername: string, flags: string): RegExp {
  return new RegExp(`@${escapeRegExp(botUsername)}(?![A-Za-z0-9-])`, flags);
}

export function containsBotMention(body: string, botUsername: string | undefined): boolean {
  return botUsername ? botMentionPattern(botUsername, "i").test(body) : false;
}

export function stripBotMention(body: string, botUsername: string): string {
  return body.replace(botMentionPattern(botUsername, "gi"), "").trim();
}

/** `/oi-review` (Open-Inspect review): the command with no mention, which GitHub does not autocomplete. */
const SLASH_REVIEW_COMMAND = /^\/oi-review$/i;
const MENTION_REVIEW_COMMAND = /^review$/i;
/** A Markdown rule line (`---`, `***`, `___`) that opens a signature, such as an agent's footer. */
const SIGNATURE_RULE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/m;

/** The comment's text above a trailing signature, so a tool's footer cannot hide a command. */
function withoutSignature(body: string): string {
  const rule = SIGNATURE_RULE.exec(body);
  return (rule ? body.slice(0, rule.index) : body).trim();
}

/**
 * Whether a PR comment asks for the review a review request starts: its text above any trailing
 * signature (a Markdown rule line and what follows, such as an agent's attribution footer) is
 * `/oi-review`, or a bot mention plus `review`, in any case. Anything else is not a command, so a
 * request with instructions stays an ordinary mention. GitHub's API cannot request a review from a
 * GitHub App, so automations and agents have no other way to ask for one.
 */
export function isReviewCommand(body: string, botUsername: string | undefined): boolean {
  const text = withoutSignature(body);
  if (SLASH_REVIEW_COMMAND.test(text)) return true;
  return (
    !!botUsername &&
    containsBotMention(text, botUsername) &&
    MENTION_REVIEW_COMMAND.test(stripBotMention(text, botUsername))
  );
}

/** Whether a comment is addressed to the bot: it mentions the bot, or is a review command. */
export function addressesBot(body: string, botUsername: string | undefined): boolean {
  return containsBotMention(body, botUsername) || isReviewCommand(body, botUsername);
}
