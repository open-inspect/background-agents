/**
 * Per-thread record that the thread's session is working on prompts, so the
 * Stop button and the `stop` keyword know there is something to stop. The
 * bot's service identity cannot read a session's status, so the bot keeps this
 * marker itself: a prompt's message id is added when the prompt is accepted and
 * removed when that message's completion is processed or the message is
 * stopped. The session is running while any message id remains.
 *
 * It lives under its own key rather than inside the thread→session record,
 * which is rewritten read-modify-write on every prompt.
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { EXECUTION_STOPPED_ERROR } from "@open-inspect/shared/types/session-api";
import { z } from "zod";
import type { Env } from "../types";

/** Safety net for a marker whose completion never arrives; stopping stays harmless past it. */
const RUNNING_TURN_TTL_MS = 6 * 60 * 60 * 1000;
/** How long a stop request lets the control plane's stop failure go unposted. */
const STOP_REQUESTED_TTL_MS = 5 * 60 * 1000;
/** How long a completion remembers its message, for a marker written just after it. */
const COMPLETED_MESSAGE_TTL_MS = 10 * 60 * 1000;

/** The control plane's failure reason for an execution stopped on request. */
export const STOP_FAILURE_ERROR = EXECUTION_STOPPED_ERROR;

/** How a turn ended, kept with its tombstone for a card created after the turn settled. */
export type TurnOutcome = "done" | "failed" | "stopped";

const completedMessageSchema = z.object({ outcome: z.enum(["done", "failed", "stopped"]) });

const runningTurnSchema = z.object({
  sessionId: z.string().min(1),
  messageIds: z.array(z.string().min(1)),
  /** The session has a status card, which renders Stop and the end of the turn itself. */
  card: z.literal(true).optional(),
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

const stopRequestedSchema = z.array(z.string());

function getStopRequestedKey(sessionId: string): string {
  return `stop-requested:${encodeURIComponent(sessionId)}`;
}

function getCompletedMessageKey(sessionId: string, messageId: string): string {
  return `completed-message:${encodeURIComponent(sessionId)}:${encodeURIComponent(messageId)}`;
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
 * ones already running and keeps their acknowledgement. Returns false, writing
 * nothing, when the prompt's completion was already processed: a fast turn can
 * finish before its acceptance is recorded.
 */
export async function markTurnRunning(
  env: Env,
  channel: string,
  threadTs: string,
  turn: { sessionId: string; messageId: string; ack?: RunningTurn["ack"]; card?: boolean }
): Promise<boolean> {
  const store = createKvCacheStore(env.SLACK_KV);
  if ((await store.get(getCompletedMessageKey(turn.sessionId, turn.messageId))) !== null) {
    return false;
  }
  const previous = await lookupRunningTurn(env, channel, threadTs).catch(() => null);
  const same = previous?.sessionId === turn.sessionId ? previous : undefined;
  await writeRunningTurn(env, channel, threadTs, {
    sessionId: turn.sessionId,
    messageIds: same?.messageIds.includes(turn.messageId)
      ? same.messageIds
      : [...(same?.messageIds ?? []), turn.messageId],
    ack: turn.ack ?? same?.ack,
    ...(turn.card || same?.card ? { card: true as const } : {}),
  });
  return true;
}

/**
 * A message's turn ended on its own. Returns the acknowledgement to settle when
 * that was the session's last running message, and null otherwise.
 */
export async function finishTurn(
  env: Env,
  channel: string,
  threadTs: string,
  sessionId: string,
  messageId: string,
  outcome: TurnOutcome = "done"
): Promise<{ ack: RunningTurn["ack"] } | null> {
  // Always leave a tombstone: a marker written late skips the message, and a card created
  // or a turn accepted after this completion reads the outcome from it.
  await createKvCacheStore(env.SLACK_KV).put(
    getCompletedMessageKey(sessionId, messageId),
    JSON.stringify({ outcome }),
    { ttlMs: COMPLETED_MESSAGE_TTL_MS }
  );
  const turn = await lookupRunningTurn(env, channel, threadTs);
  if (!turn || turn.sessionId !== sessionId || !turn.messageIds.includes(messageId)) {
    return null;
  }
  const remaining = turn.messageIds.filter((id) => id !== messageId);
  if (remaining.length > 0) {
    await writeRunningTurn(env, channel, threadTs, { ...turn, messageIds: remaining });
    return null;
  }
  await createKvCacheStore(env.SLACK_KV).delete(getRunningTurnKey(channel, threadTs));
  return { ack: turn.ack };
}

/**
 * Note that a stop is about to be sent for the messages the session is running,
 * so the control plane's stop failure for exactly those is recognised even if
 * its completion arrives before the stop call returns.
 */
export async function markStopRequested(
  env: Env,
  sessionId: string,
  messageIds: string[]
): Promise<void> {
  const store = createKvCacheStore(env.SLACK_KV);
  const key = getStopRequestedKey(sessionId);
  const earlier = stopRequestedSchema.safeParse(await store.get(key, "json"));
  const ids = new Set([...(earlier.success ? earlier.data : []), ...messageIds]);
  await store.put(key, JSON.stringify([...ids]), { ttlMs: STOP_REQUESTED_TTL_MS });
}

/** The stop did not go through. */
export async function clearStopRequested(env: Env, sessionId: string): Promise<void> {
  await createKvCacheStore(env.SLACK_KV).delete(getStopRequestedKey(sessionId));
}

/** How a message's turn ended, when it settled before its marker was written; null otherwise. */
export async function lookupCompletedOutcome(
  env: Env,
  sessionId: string,
  messageId: string
): Promise<TurnOutcome | null> {
  const data = await createKvCacheStore(env.SLACK_KV).get(
    getCompletedMessageKey(sessionId, messageId),
    "json"
  );
  const parsed = completedMessageSchema.safeParse(data);
  // A tombstone without a readable outcome still means the turn ended.
  return parsed.success ? parsed.data.outcome : data === null ? null : "done";
}

/**
 * Replace the acknowledgement's blocks while the session is still running. Does
 * nothing once the marker is gone, so a settled turn is never brought back.
 */
export async function updateRunningAck(
  env: Env,
  channel: string,
  threadTs: string,
  sessionId: string,
  blocks: Array<Record<string, unknown>>
): Promise<void> {
  const turn = await lookupRunningTurn(env, channel, threadTs);
  if (!turn?.ack || turn.sessionId !== sessionId) return;
  await writeRunningTurn(env, channel, threadTs, { ...turn, ack: { ...turn.ack, blocks } });
}

/** Whether a stop was recently requested while this message was running. */
export async function isStopRequested(
  env: Env,
  sessionId: string,
  messageId: string
): Promise<boolean> {
  const data = await createKvCacheStore(env.SLACK_KV).get(getStopRequestedKey(sessionId), "json");
  const ids = stopRequestedSchema.safeParse(data);
  return ids.success && ids.data.includes(messageId);
}
