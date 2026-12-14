/**
 * The state reaction on the user's original message: one emoji at a time,
 * swapped by adding the new one before removing the old, so the message never
 * shows nothing. A crash between the two leaves both until the next swap
 * removes the stale one.
 */

import { addReaction, removeReaction } from "@open-inspect/shared/slack";
import { createLogger } from "../logger";
import type { Env } from "../types";
import { markEmojiMissing } from "./emoji";

const log = createLogger("card-reaction");

export interface ReactionSwap {
  /** The emoji now on the message as far as the bot knows. */
  reaction: string | null;
  /** Slack rate limited the swap: when to try again. The card's alarm does the retry. */
  retryAfterMs?: number;
}

/**
 * Put `desired` on `originTs` in place of `current`. When Slack does not know
 * `desired` (`invalid_name`, a custom emoji nobody uploaded) and a standard
 * `fallback` exists, the name is remembered as missing and the fallback goes on
 * instead. On a rate limit nothing is retried here: the caller is told how long
 * to wait and keeps `current`. Never throws and never sleeps.
 */
export async function swapStateReaction(
  env: Env,
  target: { channel: string; originTs: string | undefined },
  current: string | null,
  desired: string,
  fallback?: string
): Promise<ReactionSwap> {
  const { channel, originTs } = target;
  if (!originTs || current === desired) return { reaction: current };
  try {
    let added = await addReaction(env.SLACK_BOT_TOKEN, channel, originTs, desired);
    if (!added.ok && added.error === "invalid_name" && fallback) {
      log.info("card.reaction.fallback", { channel, reaction: desired, fallback });
      await markEmojiMissing(env, desired);
      desired = fallback;
      if (current === desired) return { reaction: current };
      added = await addReaction(env.SLACK_BOT_TOKEN, channel, originTs, desired);
    }
    if (!added.ok && added.error === "ratelimited") {
      return { reaction: current, retryAfterMs: (added.retryAfter ?? 5) * 1000 };
    }
    if (!added.ok && added.error !== "already_reacted") {
      log.warn("card.reaction.add", {
        channel,
        message_ts: originTs,
        reaction: desired,
        slack_error: added.error,
      });
      return { reaction: current };
    }
    if (current) {
      const removed = await removeReaction(env.SLACK_BOT_TOKEN, channel, originTs, current);
      if (!removed.ok && removed.error === "ratelimited") {
        // Both emoji are on for now. Reporting `current` makes the retry add `desired`
        // again (already_reacted is fine) and remove `current`.
        return { reaction: current, retryAfterMs: (removed.retryAfter ?? 5) * 1000 };
      } else if (!removed.ok && removed.error !== "no_reaction") {
        log.warn("card.reaction.remove", {
          channel,
          message_ts: originTs,
          reaction: current,
          slack_error: removed.error,
        });
      }
    }
    return { reaction: desired };
  } catch (error) {
    log.warn("card.reaction.swap", {
      channel,
      message_ts: originTs,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return { reaction: current };
  }
}
