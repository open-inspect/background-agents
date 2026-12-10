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
const SLASH_REVIEW_COMMAND = /^\/oi-review(?![A-Za-z0-9-])/i;
const MENTION_REVIEW_COMMAND = /^review(?![A-Za-z0-9-])/i;

/**
 * Whether a PR comment asks for the review a review request starts: it starts with `/oi-review`,
 * or it mentions the bot and its text without the mentions starts with the word `review`, in any
 * case. Text after the command, such as an agent's attribution footer, does not stop it being one,
 * and never reaches the review prompt. GitHub's API cannot request a review from a GitHub App, so
 * automations and agents have no other way to ask for one.
 */
export function isReviewCommand(body: string, botUsername: string | undefined): boolean {
  const text = body.trim();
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
