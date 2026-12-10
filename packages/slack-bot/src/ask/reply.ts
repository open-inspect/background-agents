import { getBotIdentity } from "../bot-identity";
import { stripMentions } from "../dm-utils";
import type { Env } from "../types";
import { submitAnswer } from "./answer";
import { loadOpenAsk } from "./store";

/**
 * A reply in a thread with an open question answers it, even without a mention: the session is
 * waiting for it. Returns true when the reply was consumed as an answer attempt, so it is not
 * also handled as a new request.
 */
export async function handleAskReply(
  event: {
    type: string;
    text?: string;
    user?: string;
    channel?: string;
    ts?: string;
    thread_ts?: string;
    subtype?: string;
  },
  env: Env,
  traceId: string | undefined
): Promise<boolean> {
  if (event.type !== "message" && event.type !== "app_mention") return false;
  if (event.subtype || !event.thread_ts || !event.user || !event.channel || !event.text) {
    return false;
  }
  const open = await loadOpenAsk(env, event.channel, event.thread_ts);
  if (!open || !open.allowFreeText) return false;
  // Slack delivers a reply that mentions the bot twice, as `message` and as `app_mention`.
  // Take the mention, and leave the `message` copy alone so one reply is one answer.
  if (event.type === "message") {
    const botUserId = (await getBotIdentity(env, traceId))?.userId;
    if (botUserId && event.text.includes(`<@${botUserId}>`)) return false;
  }
  const answer = stripMentions(event.text).trim();
  if (!answer) return false;
  await submitAnswer(env, {
    questionId: open.questionId,
    answer,
    user: event.user,
    replyTs: event.ts,
    traceId,
  });
  return true;
}
