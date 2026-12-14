/**
 * The bot's side of the session card: thin calls to the card's Durable Object
 * (`card-do.ts`, logic in `core.ts`). No function here throws, and none is worth
 * delaying the completion post for.
 *
 * Callers decide whether a session has a card before calling (the
 * `sessionCard` flag on the thread mapping, the callback context and the
 * running-turn marker), so a card-less session never touches the Durable Object.
 */

import type { SlackPullRequestSnapshot } from "@open-inspect/shared/types/session-api";
import { createLogger } from "../logger";
import type { Env } from "../types";
import type { CardOp } from "./card-do";
import type { CardCreateInit, PullRequestOutcome } from "./core";
import type { CardEvent, CardState } from "./state";

const log = createLogger("card");

async function callCard<T>(env: Env, sessionId: string, request: CardOp): Promise<T | null> {
  const namespace = env.SESSION_CARD;
  if (!namespace) return null;
  try {
    const stub = namespace.get(namespace.idFromName(sessionId));
    const response = await stub.fetch("https://session-card/op", {
      method: "POST",
      body: JSON.stringify(request),
    });
    if (!response.ok) {
      log.warn("card.call.failed", {
        session_id: sessionId,
        op: request.op,
        http_status: response.status,
      });
      return null;
    }
    return (await response.json()) as T;
  } catch (error) {
    log.warn("card.call.error", {
      session_id: sessionId,
      op: request.op,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return null;
  }
}

/** The session's card, or null when it has none. */
export async function loadCard(env: Env, sessionId: string): Promise<CardState | null> {
  return (await callCard<{ card: CardState | null }>(env, sessionId, { op: "get" }))?.card ?? null;
}

/**
 * Create the card for a launched session and render it into the acknowledgement
 * message. False when it could not be saved, so the caller can fall back to the
 * plain acknowledgement.
 */
export async function createSessionCard(env: Env, init: CardCreateInit): Promise<boolean> {
  return (
    (await callCard<{ ok: boolean }>(env, init.sessionId, { op: "create", init }))?.ok === true
  );
}

/** Apply a turn event to the session's card and render it. Null when there is no card. */
export async function applyCardEvent(
  env: Env,
  sessionId: string,
  event: Exclude<CardEvent, { type: "pull_request" }>
): Promise<CardState | null> {
  return (
    (await callCard<{ card: CardState | null }>(env, sessionId, { op: "event", event }))?.card ??
    null
  );
}

/** Apply a pull request snapshot; see `SessionCardCore.pullRequest`. */
export async function applyPullRequestSnapshot(
  env: Env,
  sessionId: string,
  pullRequest: SlackPullRequestSnapshot
): Promise<PullRequestOutcome> {
  return (
    (await callCard<PullRequestOutcome>(env, sessionId, { op: "pull_request", pullRequest })) ?? {
      card: null,
      changed: false,
      claimedMerge: false,
    }
  );
}

export async function releaseMergeNotice(env: Env, sessionId: string, url: string): Promise<void> {
  await callCard(env, sessionId, { op: "release_merge_notice", url });
}

/** Render the card from its current state, for a stale control. False when there is no card. */
export async function rerenderCard(env: Env, sessionId: string): Promise<boolean> {
  return (await callCard<{ found: boolean }>(env, sessionId, { op: "rerender" }))?.found === true;
}

/** Record that the agent is working, optionally on `text`; see `SessionCardCore.step`. */
export async function noteCardStep(
  env: Env,
  sessionId: string,
  text: string | null
): Promise<void> {
  await callCard(env, sessionId, { op: "step", text });
}
