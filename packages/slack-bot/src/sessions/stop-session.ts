import { updateMessage } from "@open-inspect/shared/slack";
import { createLogger } from "../logger";
import { buildSettledWorkingMessage, buildStopRequestedWorkingMessage } from "../messages/blocks";
import type { Env } from "../types";
import { stopSession } from "./control-plane-client";
import { resolveEnrolledSlackActor } from "./enrolled-actor";
import {
  clearStopRequested,
  finishTurn,
  lookupRunningTurn,
  markStopRequested,
  updateRunningAck,
} from "./running-turn-store";

const log = createLogger("handler");

const STOP_FORBIDDEN_MESSAGE = "You don't have permission to stop this session.";
const STOP_UNAVAILABLE_MESSAGE = "Sorry, I couldn't stop the session. Please try again.";
const STOP_STALE_MESSAGE = "This session is no longer available from this channel.";
export const NOT_RUNNING_MESSAGE = "This session isn't running right now.";

export type StopOutcome =
  | { kind: "requested" }
  /** Nothing is running in the thread (or not the session asked about); no request was made. */
  | { kind: "not_running" }
  /** The user is told why with `message`. */
  | { kind: "refused"; message: string };

/**
 * Stop the thread's running turn on behalf of a Slack user. The user is
 * enrolled and asserted as the actor on the control plane request, so only
 * people who may manage the session can stop it. `sessionId`, when given, must
 * be the session the thread is running (a button names its own).
 */
export async function stopRunningTurn(
  env: Env,
  options: {
    channel: string;
    threadTs: string;
    userId: string;
    sessionId?: string;
    traceId?: string;
  }
): Promise<StopOutcome> {
  const { channel, threadTs, userId, traceId } = options;
  const turn = await lookupRunningTurn(env, channel, threadTs).catch((error: unknown) => {
    log.error("stop_session.lookup_failed", {
      trace_id: traceId,
      channel,
      thread_ts: threadTs,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return undefined;
  });
  if (turn === undefined) return { kind: "refused", message: STOP_UNAVAILABLE_MESSAGE };
  if (!turn || (options.sessionId !== undefined && turn.sessionId !== options.sessionId)) {
    return { kind: "not_running" };
  }

  const enrollment = await resolveEnrolledSlackActor(env, userId, traceId);
  if (!enrollment.ok) return { kind: "refused", message: enrollment.refusal };

  // Noted first: a fast stop's failure completion can beat the response.
  const noted = await markStopRequested(env, turn.sessionId, turn.messageIds).then(
    () => true,
    () => false
  );
  const result = await stopSession(env, {
    sessionId: turn.sessionId,
    channel,
    userId,
    traceId,
  });
  if (!result.ok) {
    if (noted) await clearStopRequested(env, turn.sessionId).catch(() => null);
    const message =
      result.reason === "forbidden"
        ? STOP_FORBIDDEN_MESSAGE
        : result.reason === "stale"
          ? STOP_STALE_MESSAGE
          : STOP_UNAVAILABLE_MESSAGE;
    return { kind: "refused", message };
  }

  // The control plane acknowledges a stop even when nothing was processing, so
  // this only records the request; the turn's own completion is the outcome.
  // A turn that finished while the stop was in flight was already settled
  // (and its message rewritten); a request notice would be stale.
  const current = await lookupRunningTurn(env, channel, threadTs).catch(() => null);
  const stillRunning =
    current?.sessionId === turn.sessionId &&
    current.messageIds.some((id) => turn.messageIds.includes(id));
  if (turn.ack && stillRunning) {
    const requested = buildStopRequestedWorkingMessage(turn.ack.blocks, userId);
    const update = await updateMessage(env.SLACK_BOT_TOKEN, channel, turn.ack.ts, requested.text, {
      blocks: requested.blocks,
    }).catch(() => null);
    if (update && !update.ok) {
      log.warn("stop_session.ack_update_failed", {
        trace_id: traceId,
        channel,
        message_ts: turn.ack.ts,
        slack_error: update.error,
      });
    } else if (update) {
      // So settling the turn keeps the notice when it removes the button.
      await updateRunningAck(env, channel, threadTs, turn.sessionId, requested.blocks).catch(
        () => null
      );
    }
  }
  return { kind: "requested" };
}

/**
 * A turn ended on its own: forget it and take the Stop button off the
 * acknowledgement that offered it. Best effort; the control plane's completion
 * is already being delivered.
 */
export async function settleRunningTurn(
  env: Env,
  job: { channel: string; threadTs: string; sessionId: string; messageId: string; traceId?: string }
): Promise<void> {
  const { channel, threadTs, sessionId, messageId, traceId } = job;
  try {
    const finished = await finishTurn(env, channel, threadTs, sessionId, messageId);
    if (!finished?.ack) return;
    const settled = buildSettledWorkingMessage(finished.ack.blocks);
    await updateMessage(env.SLACK_BOT_TOKEN, channel, finished.ack.ts, settled.text, {
      blocks: settled.blocks,
    });
  } catch (error) {
    log.warn("stop_session.settle_failed", {
      trace_id: traceId,
      channel,
      thread_ts: threadTs,
      session_id: sessionId,
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
