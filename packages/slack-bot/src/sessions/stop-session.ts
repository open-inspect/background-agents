import { updateMessage } from "@open-inspect/shared/slack";
import { isExecutionStoppedFailure } from "../card/stopped";
import type { CardEvent } from "../card/state";
import { applyCardEvent } from "../card/update";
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
  /** `card` is true when the session's card shows the request, so the thread needs no notice of its own. */
  | { kind: "requested"; card: boolean }
  /** Only with `requireRunning`: the session is not running; no request was made. */
  | { kind: "not_running" }
  /** The user is told why with `message`. */
  | { kind: "refused"; message: string };

/**
 * Ask the control plane to stop a session on behalf of a Slack user. The user
 * is enrolled and asserted as the actor on the request, so only people who may
 * manage the session can stop it. The control plane's stop is idempotent, so it
 * is sent whether or not the bot's running marker shows a turn; the marker only
 * decides what the acknowledgement shows. With `requireRunning` (a button for a
 * possibly stale message) nothing is sent unless the marker holds the session.
 */
export async function stopRunningTurn(
  env: Env,
  options: {
    channel: string;
    threadTs: string;
    userId: string;
    sessionId: string;
    requireRunning?: boolean;
    traceId?: string;
  }
): Promise<StopOutcome> {
  const { channel, threadTs, userId, sessionId, traceId } = options;
  const marker = await lookupRunningTurn(env, channel, threadTs).catch((error: unknown) => {
    log.error("stop_session.lookup_failed", {
      trace_id: traceId,
      channel,
      thread_ts: threadTs,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return undefined;
  });
  if (options.requireRunning && marker === undefined) {
    return { kind: "refused", message: STOP_UNAVAILABLE_MESSAGE };
  }
  const turn = marker?.sessionId === sessionId ? marker : null;
  if (options.requireRunning && !turn) return { kind: "not_running" };
  const messageIds = turn?.messageIds ?? [];

  const enrollment = await resolveEnrolledSlackActor(env, userId, traceId);
  if (!enrollment.ok) return { kind: "refused", message: enrollment.refusal };

  // Noted first: a fast stop's failure completion can beat the response.
  const noted = await markStopRequested(env, sessionId, messageIds).then(
    () => true,
    () => false
  );
  const result = await stopSession(env, {
    sessionId,
    channel,
    userId,
    traceId,
  });
  if (!result.ok) {
    if (noted) await clearStopRequested(env, sessionId).catch(() => null);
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
    current?.sessionId === sessionId && current.messageIds.some((id) => messageIds.includes(id));
  if (turn?.card && stillRunning) {
    // The card shows the request and its turn's completion settles it.
    const card = await applyCardEvent(env, sessionId, { type: "stop_requested", by: userId });
    return { kind: "requested", card: card !== null };
  }
  if (turn?.ack && stillRunning) {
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
      await updateRunningAck(env, channel, threadTs, sessionId, requested.blocks).catch(() => null);
    }
  }
  return { kind: "requested", card: false };
}

/**
 * A turn ended on its own: forget it and take the Stop button off the
 * acknowledgement that offered it. Best effort; the control plane's completion
 * is already being delivered.
 */
export async function settleRunningTurn(
  env: Env,
  job: {
    channel: string;
    threadTs: string;
    sessionId: string;
    messageId: string;
    success: boolean;
    error?: string;
    /** The session has a status card. */
    sessionCard?: boolean;
    traceId?: string;
  }
): Promise<void> {
  const { channel, threadTs, sessionId, messageId, success, traceId } = job;
  try {
    const stopped = isExecutionStoppedFailure(job);
    const finished = await finishTurn(
      env,
      channel,
      threadTs,
      sessionId,
      messageId,
      stopped ? "stopped" : success ? "done" : "failed"
    );
    // With a card, it alone shows the turn's end: a stop failure settles it as stopped, and
    // anything else as done or failed. Without one, the acknowledgement does.
    if (job.sessionCard) {
      const event: CardEvent = stopped
        ? { type: "turn_stopped", messageId }
        : { type: "turn_completed", messageId, success };
      if (await applyCardEvent(env, sessionId, event)) return;
    }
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
