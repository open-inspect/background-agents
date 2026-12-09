/**
 * Per-thread record that the thread's session is working on prompts, so the
 * Stop button and the `stop` keyword know there is something to stop. The
 * bot's service identity cannot read a session's status, so the bot keeps this
 * marker itself: a prompt's message id is added when the prompt is accepted and
 * removed when that message's completion is processed or the message is
 * stopped. The session is running while any message id remains. Messages run
 * in the order they were accepted, so the first is the one being processed.
 *
 * It lives under its own key rather than inside the thread→session record,
 * which is rewritten read-modify-write on every prompt.
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { z } from "zod";
import type { Env } from "../types";

/** Safety net for a marker whose completion never arrives; stopping stays harmless past it. */
const RUNNING_TURN_TTL_MS = 6 * 60 * 60 * 1000;
/** How long a stopped message's late failure completion is recognised and not posted. */
const STOPPED_MESSAGE_TTL_MS = 60 * 60 * 1000;

const runningTurnSchema = z.object({
  sessionId: z.string().min(1),
  messageIds: z.array(z.string().min(1)),
  /** The acknowledgement message carrying the Stop button, when the session has one. */
  ack: z
    .object({
      ts: z.string().min(1),
      blocks: z.array(z.record(z.string(), z.unknown())),
    })
    .optional(),
});

export type RunningTurn = z.infer<typeof runningTurnSchema>;

function getRunningTurnKey(channel: string, threadTs: string): string {
  return `running-turn:${channel}:${threadTs}`;
}

function getStoppedMessageKey(sessionId: string, messageId: string): string {
  return `stopped-message:${encodeURIComponent(sessionId)}:${encodeURIComponent(messageId)}`;
}

/** The thread's running turn, or null. KV errors propagate so callers can tell "unknown" apart. */
export async function lookupRunningTurn(
  env: Env,
  channel: string,
  threadTs: string
): Promise<RunningTurn | null> {
  const data = await createKvCacheStore(env.SLACK_KV).get(
    getRunningTurnKey(channel, threadTs),
    "json"
  );
  const result = runningTurnSchema.safeParse(data);
  return result.success ? result.data : null;
}

async function writeRunningTurn(
  env: Env,
  channel: string,
  threadTs: string,
  turn: RunningTurn
): Promise<void> {
  await createKvCacheStore(env.SLACK_KV).put(
    getRunningTurnKey(channel, threadTs),
    JSON.stringify(turn),
    { ttlMs: RUNNING_TURN_TTL_MS }
  );
}

/**
 * Record an accepted prompt. A later prompt for the same session joins the
 * ones already running and keeps their acknowledgement.
 */
export async function markTurnRunning(
  env: Env,
  channel: string,
  threadTs: string,
  turn: { sessionId: string; messageId: string; ack?: RunningTurn["ack"] }
): Promise<void> {
  const previous = await lookupRunningTurn(env, channel, threadTs).catch(() => null);
  const same = previous?.sessionId === turn.sessionId ? previous : undefined;
  await writeRunningTurn(env, channel, threadTs, {
    sessionId: turn.sessionId,
    messageIds: [...(same?.messageIds ?? []), turn.messageId],
    ack: turn.ack ?? same?.ack,
  });
}

/**
 * A message's turn ended on its own. Returns the acknowledgement to settle when
 * that was the session's last running message, and null otherwise (including
 * for a message the marker no longer holds, such as a stopped one).
 */
export async function finishTurn(
  env: Env,
  channel: string,
  threadTs: string,
  sessionId: string,
  messageId: string
): Promise<{ ack: RunningTurn["ack"] } | null> {
  const turn = await lookupRunningTurn(env, channel, threadTs);
  if (!turn || turn.sessionId !== sessionId || !turn.messageIds.includes(messageId)) return null;
  const remaining = turn.messageIds.filter((id) => id !== messageId);
  if (remaining.length > 0) {
    await writeRunningTurn(env, channel, threadTs, { ...turn, messageIds: remaining });
    return null;
  }
  await createKvCacheStore(env.SLACK_KV).delete(getRunningTurnKey(channel, threadTs));
  return { ack: turn.ack };
}

/**
 * The control plane stopped the message being processed, which is the first
 * one. Its failure completion is remembered so Slack does not post it, and the
 * message's Stop button goes with it; prompts queued behind it keep running.
 */
export async function recordStoppedTurn(
  env: Env,
  channel: string,
  threadTs: string,
  turn: RunningTurn
): Promise<void> {
  const [stoppedId, ...remaining] = turn.messageIds;
  const store = createKvCacheStore(env.SLACK_KV);
  if (stoppedId) {
    await store.put(getStoppedMessageKey(turn.sessionId, stoppedId), "1", {
      ttlMs: STOPPED_MESSAGE_TTL_MS,
    });
  }
  if (remaining.length > 0) {
    await writeRunningTurn(env, channel, threadTs, {
      sessionId: turn.sessionId,
      messageIds: remaining,
    });
  } else {
    await store.delete(getRunningTurnKey(channel, threadTs));
  }
}

/** Whether a message was stopped from Slack, so its failure completion is expected noise. */
export async function isStoppedMessage(
  env: Env,
  sessionId: string,
  messageId: string
): Promise<boolean> {
  return (
    (await createKvCacheStore(env.SLACK_KV).get(getStoppedMessageKey(sessionId, messageId))) === "1"
  );
}
