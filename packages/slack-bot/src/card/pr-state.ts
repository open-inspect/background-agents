/**
 * Pull request state arriving from the control plane for a session whose card
 * is on: a row on the card, the state reaction follows it, a merge is announced
 * once, and the thread keeps its session mapping for as long as a pull request
 * is open. The card's Durable Object decides what changed and who announces.
 */

import { postMessage } from "@open-inspect/shared/slack";
import type { SlackPullRequestSnapshot } from "@open-inspect/shared/types/session-api";
import { createLogger } from "../logger";
import { setThreadSessionExtended } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { currentCardEmoji } from "./emoji";
import { formatPullRequestTitle } from "./render";
import { hasOpenPullRequest } from "./state";
import { applyPullRequestSnapshot, releaseMergeNotice } from "./update";

const log = createLogger("card-pr-state");

const MERGED_TITLE_MAX_LENGTH = 100;

export function formatMergedNotice(
  pr: SlackPullRequestSnapshot,
  title: string | undefined,
  emojiName: string
): string {
  const flat = formatPullRequestTitle(title ?? pr.title, MERGED_TITLE_MAX_LENGTH);
  return `:${emojiName}: Merged <${pr.url}|#${pr.number}${flat ? ` ${flat}` : ""}>`;
}

/** Handle one `pr_state` callback for a session with a card. Never throws. */
export async function handlePullRequestState(
  env: Env,
  update: {
    sessionId: string;
    pullRequest: SlackPullRequestSnapshot;
    channel: string;
    threadTs: string;
    traceId?: string;
  }
): Promise<void> {
  const { sessionId, pullRequest, channel, threadTs, traceId } = update;
  try {
    const { card, changed, claimedMerge } = await applyPullRequestSnapshot(
      env,
      sessionId,
      pullRequest
    );
    if (!card) return;
    if (changed) {
      await setThreadSessionExtended(env, channel, threadTs, sessionId, hasOpenPullRequest(card));
    }
    if (!claimedMerge) return;

    // The card claimed the announcement before this post, so a second delivery of the
    // same merge cannot also post it; a failed post gives the claim back.
    const emoji = await currentCardEmoji(env, card.emoji);
    const posted = await postMessage(
      env.SLACK_BOT_TOKEN,
      card.channel,
      formatMergedNotice(pullRequest, card.prs[pullRequest.url]?.title, emoji.prMerged),
      { thread_ts: card.threadTs }
    ).catch(() => null);
    if (!posted?.ok) {
      log.warn("card.merged_notice", {
        trace_id: traceId,
        session_id: sessionId,
        pr_number: pullRequest.number,
        slack_error: posted?.error ?? "request_failed",
      });
      await releaseMergeNotice(env, sessionId, pullRequest.url);
    }
  } catch (error) {
    log.warn("card.pr_state", {
      trace_id: traceId,
      session_id: sessionId,
      pr_number: pullRequest.number,
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
