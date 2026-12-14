import { postEphemeral, updateMessage } from "@open-inspect/shared/slack";
import { createLogger } from "../logger";
import { enrollActor, sendPrompt } from "../sessions/control-plane-client";
import { lookupThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { resolveSlackActorIdentity } from "../user-identity";
import { answeredFallbackText, buildAnsweredBlocks } from "./blocks";
import { clearOpenAsk, loadAsk, type AskRecord } from "./store";

const log = createLogger("ask-answer");

const REFUSALS = {
  expired: "This question is no longer open.",
  answered: "Someone already answered this question.",
  forbidden: "Only the person who started this session, or its collaborators, can answer.",
  unavailable: "I couldn't send your answer. Please try again.",
} as const;

async function refuse(
  env: Env,
  record: AskRecord,
  user: string,
  message: string
): Promise<"refused"> {
  await postEphemeral(env.SLACK_BOT_TOKEN, record.channel, user, message, {
    thread_ts: record.threadTs,
  });
  return "refused";
}

/**
 * Turn a button click or a thread reply into the answer to a question. The control plane settles
 * who is first and whether this user may answer; only the winner updates the message.
 */
export async function submitAnswer(
  env: Env,
  request: {
    questionId: string;
    answer: string;
    user: string;
    /** The reply being answered with, so completion can react to it. */
    replyTs?: string;
    traceId?: string;
  }
): Promise<"answered" | "refused"> {
  const { questionId, answer, user, replyTs, traceId } = request;
  const record = await loadAsk(env, questionId);
  if (!record) {
    // The record is gone with its thread mapping, so there is nowhere to post an ephemeral.
    log.warn("ask.answer.unknown_question", { trace_id: traceId, question_id: questionId });
    return "refused";
  }
  const thread = await lookupThreadSession(env, record.channel, record.threadTs);
  if (!thread || thread.closed || thread.sessionId !== record.sessionId) {
    return refuse(env, record, user, REFUSALS.expired);
  }

  const actor = await resolveSlackActorIdentity(env.SLACK_BOT_TOKEN, user);
  if ((await enrollActor(env, actor, traceId)) !== "enrolled") {
    return refuse(env, record, user, REFUSALS.forbidden);
  }

  const result = await sendPrompt(env, {
    sessionId: record.sessionId,
    channel: record.channel,
    content: answer,
    authorId: `slack:${user}`,
    answersQuestionId: questionId,
    callbackContext: {
      source: "slack",
      channel: record.channel,
      threadTs: record.threadTs,
      repoFullName: thread.repoFullName,
      model: thread.model,
      reasoningEffort: thread.reasoningEffort,
      ...(replyTs ? { reactionMessageTs: replyTs } : {}),
      requesterSlackId: user,
    },
    traceId,
  });
  if (!result.ok) {
    if (result.reason === "question_answered") return refuse(env, record, user, REFUSALS.answered);
    if (result.reason === "forbidden") return refuse(env, record, user, REFUSALS.forbidden);
    if (result.reason === "stale") return refuse(env, record, user, REFUSALS.expired);
    return refuse(env, record, user, REFUSALS.unavailable);
  }

  await clearOpenAsk(env, record);
  const update = await updateMessage(
    env.SLACK_BOT_TOKEN,
    record.channel,
    record.messageTs,
    answeredFallbackText(record, user, answer),
    { blocks: buildAnsweredBlocks(record, user, answer) }
  );
  if (!update.ok) {
    log.warn("ask.answer.update_failed", {
      trace_id: traceId,
      question_id: questionId,
      slack_error: update.error,
    });
  }
  return "answered";
}
