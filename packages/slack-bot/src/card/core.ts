/**
 * The logic of one session card, run inside that card's Durable Object.
 *
 * Every operation runs one at a time (`serial`), including its Slack calls,
 * because a Durable Object lets another request in whenever one awaits network
 * I/O. That is what makes read, reduce, render and write one unit: a turn event
 * and a pull request event can no longer overwrite each other's bookkeeping,
 * and a merge is claimed before it is announced.
 *
 * The card is best-effort by design: nothing here throws, Slack errors are
 * logged, and a render Slack rate limited is owed (`dirtyAt`) and retried from
 * the DO alarm instead of slept on.
 *
 * Rate limiting: `chat.update` is limited per method per workspace, not per
 * message. Step-only renders are throttled per card and skipped while a 429
 * backoff (shared through KV) is in force; structural renders (state, pull
 * request rows, buttons) always try, deferring to the alarm under a backoff.
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { postMessage, updateMessage } from "@open-inspect/shared/slack";
import type { SlackPullRequestSnapshot } from "@open-inspect/shared/types/session-api";
import { createLogger } from "../logger";
import type { Env } from "../types";
import {
  configuredCardEmoji,
  fallbackFor,
  loadMissingEmoji,
  resolveCardEmoji,
  type CardEmoji,
} from "./emoji";
import { isThreadSessionClosed, setThreadSessionExtended } from "../sessions/thread-session-store";
import { swapStateReaction } from "./reactions";
import { desiredReaction, effectiveState, renderCard } from "./render";
import {
  CARD_TTL_MS,
  cardExpiresAt,
  cardStateSchema,
  hasOpenPullRequest,
  isRunning,
  isStaleRevision,
  newCard,
  reduceCard,
  STEP_FRESH_MS,
  stepSchema,
  type CardEvent,
  type CardState,
  type CardStep,
} from "./state";

const log = createLogger("card");

/** The least time between two step-line edits of one card. */
export const STEP_RENDER_INTERVAL_MS = 10_000;
/** How long to back off when Slack rate limits without saying for how long. */
const DEFAULT_BACKOFF_MS = 30_000;
/** The least time between posts of a replacement for a deleted card. */
export const CARD_REPOST_INTERVAL_MS = 10 * 60 * 1000;
const BACKOFF_KEY = "slack-backoff:chat.update";
/** KV expires entries no sooner than this, so the resume time itself is stored as the value. */
const BACKOFF_KEY_TTL_MS = 2 * 60 * 1000;

/** Slack says the message can no longer be edited, but a new one could be posted. */
const CARD_GONE_ERRORS = new Set(["message_not_found", "cant_update_message"]);
/** Slack says nothing can be posted or edited in this channel any more. */
const CHANNEL_GONE_ERRORS = new Set(["channel_not_found", "is_archived", "not_in_channel"]);

const CARD_KEY = "card";
const STEP_KEY = "step";
/** Pull requests reported before the card exists, applied when it is created. */
const PENDING_PRS_KEY = "pending-prs";
const MAX_PENDING_PRS = 20;

/** The part of Durable Object storage the card uses, so tests can supply their own. */
export interface CardStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export type CardCreateInit = Omit<Parameters<typeof newCard>[0], "now">;

export interface PullRequestOutcome {
  card: CardState | null;
  /** The card's pull requests changed, so the thread mapping's lifetime may need renewing. */
  changed: boolean;
  /** This call claimed the merge announcement for the pull request: the caller posts it. */
  claimedMerge: boolean;
}

export class SessionCardCore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: CardStorage,
    private readonly env: Env,
    private readonly clock: () => number = Date.now
  ) {}

  /** Run `work` after every earlier operation, whatever their outcome. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async loadCard(): Promise<CardState | null> {
    const parsed = cardStateSchema.safeParse(await this.storage.get(CARD_KEY));
    return parsed.success ? parsed.data : null;
  }

  private async loadStep(now: number): Promise<CardStep | null> {
    const parsed = stepSchema.safeParse(await this.storage.get(STEP_KEY));
    // Freshness is judged from the value: the step is never expired by storage.
    return parsed.success && now - parsed.data.at < STEP_FRESH_MS ? parsed.data : null;
  }

  /** Save the card, renew its lifetime, and arm the alarm for what it owes next. */
  private async save(card: CardState, now: number): Promise<CardState> {
    const saved = { ...card, touchedAt: now };
    await this.storage.put(CARD_KEY, saved);
    await this.arm(saved);
    return saved;
  }

  private async arm(card: CardState): Promise<void> {
    const due = [cardExpiresAt(card), ...(card.dirtyAt ? [card.dirtyAt] : [])];
    await this.storage.setAlarm(Math.min(...due));
  }

  async get(): Promise<CardState | null> {
    return this.serial(() => this.loadCard());
  }

  /** Create the card for a launched session and render it into the acknowledgement message. */
  create(init: CardCreateInit): Promise<boolean> {
    return this.serial(async () => {
      const now = this.clock();
      try {
        const pending = await this.takePendingPullRequests();
        let fresh = newCard({ ...init, now });
        for (const pullRequest of pending) {
          fresh = reduceCard(fresh, { type: "pull_request", pullRequest }, now);
        }
        // A merge that happened before the card existed is not announced late.
        fresh = {
          ...fresh,
          mergedNoticed: Object.entries(fresh.prs)
            .filter(([, pr]) => pr.lifecycle === "merged")
            .map(([url]) => url),
        };
        const card = await this.save(fresh, now);
        await this.finish(card, null, true, now);
        // Pull requests queued before the card existed keep the thread mapping alive too.
        if (hasOpenPullRequest(card)) {
          await setThreadSessionExtended(
            this.env,
            init.channel,
            init.threadTs,
            init.sessionId,
            true
          ).catch((error: unknown) => this.failed("card.create.extend", error));
        }
        return true;
      } catch (error) {
        log.warn("card.create", {
          session_id: init.sessionId,
          error: error instanceof Error ? error : new Error(String(error)),
        });
        return false;
      }
    });
  }

  /** Apply one turn event and render. Null when the session has no card. */
  event(event: Exclude<CardEvent, { type: "pull_request" }>): Promise<CardState | null> {
    return this.serial(async () => {
      const now = this.clock();
      try {
        const card = await this.loadCard();
        if (!card) return null;
        const reduced = reduceCard(card, event, now);
        if (reduced === card) return card;
        const saved = await this.save(reduced, now);
        return await this.finish(saved, await this.loadStep(now), true, now);
      } catch (error) {
        return this.failed("card.event", error, event.type);
      }
    });
  }

  /**
   * Apply a pull request snapshot. A merge is claimed here, under the same lock that
   * reads the card, so two deliveries of one merge announce it once.
   */
  pullRequest(pullRequest: SlackPullRequestSnapshot): Promise<PullRequestOutcome> {
    return this.serial(async () => {
      const now = this.clock();
      try {
        const card = await this.loadCard();
        if (!card) {
          // The pull request outran the card: keep it, without rendering, for `create`.
          await this.keepPendingPullRequest(pullRequest, now);
          return { card: null, changed: false, claimedMerge: false };
        }
        const reduced = reduceCard(card, { type: "pull_request", pullRequest }, now);
        const row = reduced.prs[pullRequest.url];
        const claimedMerge =
          row?.lifecycle === "merged" && !reduced.mergedNoticed.includes(pullRequest.url);
        if (reduced === card && !claimedMerge) return { card, changed: false, claimedMerge };
        const next = claimedMerge
          ? { ...reduced, mergedNoticed: [...reduced.mergedNoticed, pullRequest.url] }
          : reduced;
        const saved = await this.save(next, now);
        if (reduced === card) return { card: saved, changed: false, claimedMerge };
        const shown = await this.finish(saved, await this.loadStep(now), true, now);
        return { card: shown, changed: true, claimedMerge };
      } catch (error) {
        return {
          card: this.failed("card.pull_request", error),
          changed: false,
          claimedMerge: false,
        };
      }
    });
  }

  /** The merge announcement could not be posted: let the next event claim it again. */
  releaseMergeNotice(url: string): Promise<void> {
    return this.serial(async () => {
      const card = await this.loadCard();
      if (!card?.mergedNoticed.includes(url)) return;
      await this.save(
        { ...card, mergedNoticed: card.mergedNoticed.filter((noticed) => noticed !== url) },
        this.clock()
      );
    });
  }

  /** Render the card from its current state, for a control that has gone stale. */
  rerender(): Promise<boolean> {
    return this.serial(async () => {
      const now = this.clock();
      try {
        const card = await this.loadCard();
        if (!card) return false;
        await this.finish(card, await this.loadStep(now), true, now);
        return true;
      } catch (error) {
        this.failed("card.rerender", error);
        return true;
      }
    });
  }

  /**
   * Record that the agent is working, optionally on `text`, and refresh the step line.
   * Edits are throttled per card, and the flip from starting to working skips the throttle.
   */
  step(text: string | null): Promise<void> {
    return this.serial(async () => {
      const now = this.clock();
      try {
        const card = await this.loadCard();
        // A finished or stopped card is not working, whatever a late callback says.
        if (!card || card.openTurns.length === 0 || !isRunning(card.state)) return;
        // A step from an earlier turn says nothing about this one.
        const recorded = await this.loadStep(now);
        const previous = recorded && recorded.at >= card.stateAt ? recorded : null;
        const step: CardStep = {
          text: text ?? previous?.text ?? "",
          at: now,
          renderedText: previous?.renderedText,
          lastRenderAt: previous?.lastRenderAt,
        };
        const startedWorking =
          effectiveState(card, previous) !== "working" && effectiveState(card, step) === "working";
        const changed = step.text !== (step.renderedText ?? "");
        const due = now - (step.lastRenderAt ?? 0) >= STEP_RENDER_INTERVAL_MS;
        if (!startedWorking && !(changed && due)) {
          await this.storage.put(STEP_KEY, step);
          return;
        }
        const rendered = { ...step, renderedText: step.text, lastRenderAt: now };
        await this.storage.put(STEP_KEY, rendered);
        // Never owed a retry: a skipped step edit is healed by the next one.
        await this.finish(card, rendered, false, now);
      } catch (error) {
        this.failed("card.step", error);
      }
    });
  }

  /** The alarm: drop an expired card, or render what a rate limit left owed. */
  alarm(): Promise<void> {
    return this.serial(async () => {
      const now = this.clock();
      try {
        const card = await this.loadCard();
        if (!card) {
          // Only pull requests kept for a card that never came: drop them.
          await this.storage.deleteAll();
          return;
        }
        if (now >= cardExpiresAt(card)) {
          await this.storage.deleteAll();
          return;
        }
        if (card.dirtyAt && now >= card.dirtyAt) {
          // The thread was closed (or its binding revoked) since the edit was deferred.
          if (await isThreadSessionClosed(this.env, card.channel, card.threadTs, card.sessionId)) {
            const { dirtyAt: _dropped, ...rest } = card;
            await this.save(rest, now);
            return;
          }
          await this.finish(card, await this.loadStep(now), true, now);
          return;
        }
        await this.arm(card);
      } catch (error) {
        this.failed("card.alarm", error);
      }
    });
  }

  private async keepPendingPullRequest(
    pullRequest: SlackPullRequestSnapshot,
    now: number
  ): Promise<void> {
    const kept = (await this.storage.get<SlackPullRequestSnapshot[]>(PENDING_PRS_KEY)) ?? [];
    const held = kept.find((pr) => pr.url === pullRequest.url);
    // An older snapshot arriving late must not replace the newer one already kept.
    if (held && isStaleRevision(held.revision, pullRequest.revision)) return;
    const next = [...kept.filter((pr) => pr.url !== pullRequest.url), pullRequest].slice(
      -MAX_PENDING_PRS
    );
    await this.storage.put(PENDING_PRS_KEY, next);
    // Nothing else would ever clear them if the card is never created.
    await this.storage.setAlarm(now + CARD_TTL_MS);
  }

  private async takePendingPullRequests(): Promise<SlackPullRequestSnapshot[]> {
    const kept = (await this.storage.get<SlackPullRequestSnapshot[]>(PENDING_PRS_KEY)) ?? [];
    if (kept.length > 0) await this.storage.put(PENDING_PRS_KEY, []);
    return kept;
  }

  private failed(event: string, error: unknown, detail?: string): null {
    log.warn(event, {
      detail,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return null;
  }

  /**
   * Bring the card message and the state reaction in line with `card`, then save what
   * that changed (a replaced card message, the reaction, an owed retry). Returns the
   * card as saved. Runs inside an operation, so nothing else writes meanwhile.
   */
  private async finish(
    card: CardState,
    step: CardStep | null,
    structural: boolean,
    now: number
  ): Promise<CardState> {
    let next = card;
    let retryAt: number | undefined;
    try {
      const configured = configuredCardEmoji(card.emoji);
      if (structural) {
        // First, so a custom emoji Slack turns out not to know is remembered before the
        // message is rendered with it.
        const desired = desiredReaction(
          card,
          step,
          resolveCardEmoji(configured, await loadMissingEmoji(this.env))
        );
        const swap = await swapStateReaction(
          this.env,
          { channel: card.channel, originTs: card.originTs },
          card.reaction,
          desired,
          fallbackFor(configured, desired)
        );
        next = { ...next, reaction: swap.reaction };
        if (swap.retryAfterMs !== undefined) retryAt = now + swap.retryAfterMs;
      }
      const emoji = resolveCardEmoji(configured, await loadMissingEmoji(this.env));
      const written = await this.writeCardMessage(next, step, emoji, structural, now);
      next = written.card;
      if (written.retryAt !== undefined) retryAt = Math.max(retryAt ?? 0, written.retryAt);
    } catch (error) {
      this.failed("card.present", error);
    }
    if (structural) {
      const { dirtyAt: _settled, ...rest } = next;
      next = retryAt !== undefined ? { ...rest, dirtyAt: retryAt } : rest;
    }
    return JSON.stringify(next) === JSON.stringify(card) ? card : this.save(next, now);
  }

  /** Write the card message. Never sleeps: a structural render under a backoff is owed to the alarm. */
  private async writeCardMessage(
    card: CardState,
    step: CardStep | null,
    emoji: CardEmoji,
    structural: boolean,
    now: number
  ): Promise<{ card: CardState; retryAt?: number }> {
    if (card.disabled) return { card };
    const rendered = renderCard(card, step, this.env.WEB_APP_URL, emoji);

    const resumeAt = await this.backoffResumeAt();
    if (resumeAt > now) return structural ? { card, retryAt: resumeAt } : { card };

    if (card.cardTs === null) {
      // The card was deleted. Replace it at a structural change, not more than once per interval.
      if (!structural) return { card };
      if (card.cardLostAt && now - card.cardLostAt < CARD_REPOST_INTERVAL_MS) {
        return { card, retryAt: card.cardLostAt + CARD_REPOST_INTERVAL_MS };
      }
      const posted = await postMessage(this.env.SLACK_BOT_TOKEN, card.channel, rendered.text, {
        thread_ts: card.threadTs,
        blocks: rendered.blocks,
      });
      if (posted.ok) {
        const { cardLostAt: _recovered, ...rest } = card;
        return { card: { ...rest, cardTs: posted.ts } };
      }
      return this.handleSlackFailure(card, posted, structural, now);
    }

    const result = await updateMessage(
      this.env.SLACK_BOT_TOKEN,
      card.channel,
      card.cardTs,
      rendered.text,
      { blocks: rendered.blocks }
    );
    return result.ok ? { card } : this.handleSlackFailure(card, result, structural, now);
  }

  private async handleSlackFailure(
    card: CardState,
    failure: { error: string; retryAfter?: number },
    structural: boolean,
    now: number
  ): Promise<{ card: CardState; retryAt?: number }> {
    const base = { session_id: card.sessionId, channel: card.channel, slack_error: failure.error };
    if (failure.error === "ratelimited") {
      const resumeAt = now + (failure.retryAfter ? failure.retryAfter * 1000 : DEFAULT_BACKOFF_MS);
      await this.setBackoff(resumeAt);
      log.warn("card.render.ratelimited", { ...base, retry_after: failure.retryAfter });
      return structural ? { card, retryAt: resumeAt } : { card };
    }
    if (CARD_GONE_ERRORS.has(failure.error)) {
      log.info("card.render.card_gone", base);
      return { card: { ...card, cardTs: null, cardLostAt: now } };
    }
    if (CHANNEL_GONE_ERRORS.has(failure.error)) {
      log.warn("card.render.disabled", base);
      return { card: { ...card, disabled: true } };
    }
    log.warn("card.render.failed", base);
    return { card };
  }

  private async backoffResumeAt(): Promise<number> {
    const raw = await createKvCacheStore(this.env.SLACK_KV).get(BACKOFF_KEY);
    const resumeAt = raw ? Number(raw) : 0;
    return Number.isFinite(resumeAt) ? resumeAt : 0;
  }

  private async setBackoff(resumeAt: number): Promise<void> {
    await createKvCacheStore(this.env.SLACK_KV).put(BACKOFF_KEY, String(resumeAt), {
      ttlMs: BACKOFF_KEY_TTL_MS,
    });
  }
}
