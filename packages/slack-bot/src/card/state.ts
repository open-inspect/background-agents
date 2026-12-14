/**
 * The session card's state: one record per session, held by that session's
 * Durable Object (`card-core.ts`), from which the card message and the state
 * reaction are always rendered. This module is the record's shape and its pure
 * reducer; storage and Slack calls live with the DO, which serializes them.
 */

import { sessionCardEmojiSchema } from "@open-inspect/shared/types/integrations";
import type { SessionCardEmoji } from "@open-inspect/shared/types/integrations";
import type { SlackPullRequestSnapshot } from "@open-inspect/shared/types/session-api";
import { z } from "zod";

export const CARD_STATES = ["queued", "working", "done", "failed", "stopped"] as const;
export type CardStateName = (typeof CARD_STATES)[number];

/** The most early completions a card remembers. */
const MAX_COMPLETED_EARLY = 20;

/** The most pull requests one card tracks; older ones fall off. */
const MAX_TRACKED_PULL_REQUESTS = 20;
/** The step line is only worth showing while it is fresh. */
export const STEP_FRESH_MS = 10 * 60 * 1000;
/** How long an idle card is kept, and how long while a pull request is open. */
export const CARD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CARD_OPEN_PR_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const cardPullRequestSchema = z.object({
  number: z.number(),
  repo: z.string(),
  title: z.string().optional(),
  lifecycle: z.enum(["open", "closed", "merged"]),
  isDraft: z.boolean(),
  /** When this card first saw the pull request, for a stable row order. */
  seenAt: z.number(),
  /** The control plane's revision of the last accepted snapshot; an older one is ignored. */
  revision: z.number().optional(),
});

export type CardPullRequest = z.infer<typeof cardPullRequestSchema>;

export const cardStateSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1),
  channel: z.string().min(1),
  threadTs: z.string().min(1),
  /** The card message; null after Slack reported it deleted, until it is posted again. */
  cardTs: z.string().nullable(),
  /** The user's message that started the session; it carries the state reaction. */
  originTs: z.string().optional(),
  requesterSlackId: z.string().min(1),
  repoFullName: z.string(),
  /** Emoji names the workspace configured when the session started; absent roles use the defaults. */
  emoji: sessionCardEmojiSchema.optional(),
  /** Context lines the acknowledgement showed (non-default model, solo thread hint). */
  contextLines: z.array(z.string()),
  state: z.enum(CARD_STATES),
  stateAt: z.number(),
  /** Who asked to stop it, from the request until the turn's own completion settles the card. */
  stopRequestedBy: z.string().optional(),
  /** Control-plane message ids with a prompt in flight. */
  openTurns: z.array(z.string()),
  /**
   * Recent message ids whose completion arrived before the card knew the turn. A late
   * `turn_accepted` for one of them is ignored, so a finished turn is never reopened.
   */
  completedEarly: z.array(z.string()).optional(),
  /** The state emoji currently on `originTs`, so a swap removes exactly that one. */
  reaction: z.string().nullable(),
  prs: z.record(z.string(), cardPullRequestSchema),
  /** Pull request urls whose merge the thread has been told about, or is being told about. */
  mergedNoticed: z.array(z.string()),
  /** Slack refused edits for good (channel gone or archived). */
  disabled: z.literal(true).optional(),
  /** When the card message was found deleted, to pace posting a replacement. */
  cardLostAt: z.number().optional(),
  /** A render or reaction is owed from this time on (Slack rate limited it); the alarm retries. */
  dirtyAt: z.number().optional(),
  /** Last change, for the card's lifetime. */
  touchedAt: z.number(),
});

export type CardState = z.infer<typeof cardStateSchema>;

const stepSchema = z.object({
  /** Empty when only a heartbeat said the agent is working. */
  text: z.string(),
  at: z.number(),
  /** What the card last showed, so an unchanged step never causes an edit. */
  renderedText: z.string().optional(),
  lastRenderAt: z.number().optional(),
});

export type CardStep = z.infer<typeof stepSchema>;
export { stepSchema };

export type CardEvent =
  | { type: "turn_accepted"; messageId: string }
  | { type: "turn_completed"; messageId: string; success: boolean }
  /** The turn ended because it was stopped (the control plane's stop failure). */
  | { type: "turn_stopped"; messageId: string }
  /** Someone asked to stop the session. The turn's own completion is the outcome. */
  | { type: "stop_requested"; by: string }
  | { type: "pull_request"; pullRequest: SlackPullRequestSnapshot };

/** Whether a snapshot's revision is older than the one the card already holds. */
export function isStaleRevision(stored: number | undefined, incoming: number | undefined): boolean {
  return stored !== undefined && incoming !== undefined && incoming < stored;
}

/** Whether any tracked pull request is still open. */
export function hasOpenPullRequest(card: Pick<CardState, "prs">): boolean {
  return Object.values(card.prs).some((pr) => pr.lifecycle === "open");
}

/** When the card may be dropped: idle for a week, or a month while a pull request is open. */
export function cardExpiresAt(card: Pick<CardState, "prs" | "touchedAt">): number {
  return card.touchedAt + (hasOpenPullRequest(card) ? CARD_OPEN_PR_TTL_MS : CARD_TTL_MS);
}

export function isRunning(state: CardStateName): boolean {
  return state === "queued" || state === "working";
}

export function newCard(init: {
  sessionId: string;
  channel: string;
  threadTs: string;
  cardTs: string;
  originTs?: string;
  requesterSlackId: string;
  repoFullName: string;
  contextLines: string[];
  emoji?: SessionCardEmoji;
  messageId: string;
  now: number;
}): CardState {
  return {
    v: 1,
    sessionId: init.sessionId,
    channel: init.channel,
    threadTs: init.threadTs,
    cardTs: init.cardTs,
    ...(init.originTs ? { originTs: init.originTs } : {}),
    requesterSlackId: init.requesterSlackId,
    repoFullName: init.repoFullName,
    contextLines: init.contextLines,
    ...(init.emoji ? { emoji: init.emoji } : {}),
    state: "queued",
    stateAt: init.now,
    openTurns: [init.messageId],
    reaction: null,
    prs: {},
    mergedNoticed: [],
    touchedAt: init.now,
  };
}

/**
 * Apply one event to a card. Pure: the same inputs always give the same card,
 * and an event that changes nothing returns the very same object, so callers
 * can skip the write, the render and every lifetime update.
 * Rules the callers rely on:
 * - done, failed or stopped is set only when no other prompt is still in flight;
 * - a stop request changes nothing but the note of who asked: the turn's completion decides;
 * - a merged pull request never reopens, and a snapshot with an older revision than the
 *   row's is ignored (the control plane's callbacks can be delivered out of order).
 */
export function reduceCard(card: CardState, event: CardEvent, now: number): CardState {
  switch (event.type) {
    case "turn_accepted": {
      if (card.completedEarly?.includes(event.messageId)) return card;
      const openTurns = card.openTurns.includes(event.messageId)
        ? card.openTurns
        : [...card.openTurns, event.messageId];
      // A turn that ends the card's rest restarts it; a turn queued behind a running one does not.
      const resting = card.openTurns.length === 0;
      const next = { ...card, openTurns };
      if (!resting) return next;
      const { stopRequestedBy: _cleared, ...rest } = next;
      return { ...rest, state: "queued", stateAt: now };
    }
    case "stop_requested": {
      if (card.openTurns.length === 0 || card.stopRequestedBy === event.by) return card;
      return { ...card, stopRequestedBy: event.by };
    }
    case "turn_completed":
    case "turn_stopped": {
      const wasOpen = card.openTurns.includes(event.messageId);
      const openTurns = card.openTurns.filter((id) => id !== event.messageId);
      // A completion for a turn the card has not been told about yet is remembered, so its
      // acceptance arriving afterwards does not reopen it.
      const completedEarly =
        wasOpen || card.completedEarly?.includes(event.messageId)
          ? card.completedEarly
          : [...(card.completedEarly ?? []), event.messageId].slice(-MAX_COMPLETED_EARLY);
      // A completion the card never opened (a duplicate, or one that predates it) can only
      // settle a card that has nothing else running and is still claiming to run.
      if (!wasOpen && !(openTurns.length === 0 && isRunning(card.state))) {
        return completedEarly === card.completedEarly ? card : { ...card, completedEarly };
      }
      // The request is spent once a turn ends: it was what stopped it, or it came too late.
      const { stopRequestedBy, ...base } = card;
      const rest = completedEarly ? { ...base, completedEarly } : base;
      if (openTurns.length > 0) return { ...rest, openTurns };
      if (event.type === "turn_stopped") {
        return {
          ...rest,
          openTurns,
          state: "stopped",
          stateAt: now,
          ...(stopRequestedBy ? { stopRequestedBy } : {}),
        };
      }
      return { ...rest, openTurns, state: event.success ? "done" : "failed", stateAt: now };
    }
    case "pull_request": {
      const incoming = event.pullRequest;
      const existing = card.prs[incoming.url];
      if (existing?.lifecycle === "merged" && incoming.lifecycle !== "merged") return card;
      // Snapshots are delivered by independent callbacks, so an older one can arrive last.
      if (isStaleRevision(existing?.revision, incoming.revision)) return card;
      const row: CardPullRequest = {
        number: incoming.number,
        repo: incoming.repo,
        title: incoming.title ?? existing?.title,
        lifecycle: incoming.lifecycle,
        isDraft: incoming.isDraft,
        seenAt: existing?.seenAt ?? now,
        ...(incoming.revision !== undefined || existing?.revision !== undefined
          ? { revision: incoming.revision ?? existing?.revision }
          : {}),
      };
      if (existing && JSON.stringify(existing) === JSON.stringify(row)) return card;
      const prs = { ...card.prs, [incoming.url]: row };
      const urls = Object.keys(prs);
      if (urls.length > MAX_TRACKED_PULL_REQUESTS) {
        const oldest = urls.reduce((a, b) => (prs[a].seenAt <= prs[b].seenAt ? a : b));
        delete prs[oldest];
      }
      return { ...card, prs };
    }
  }
}
