/**
 * Pure rendering of the session card and its state reaction from card state.
 * No I/O: everything the message says comes from the arguments, so the same
 * state always renders the same card.
 */

import { escapeMrkdwnText } from "@open-inspect/shared/slack";
import { STOP_SESSION_ACTION_ID } from "../messages/blocks";
import type { CardEmoji } from "./emoji";
import {
  isRunning,
  type CardPullRequest,
  type CardState,
  type CardStateName,
  type CardStep,
} from "./state";

/** Pull request rows shown before "+N more". */
const MAX_PULL_REQUEST_ROWS = 6;
const PR_ROW_TITLE_MAX_LENGTH = 80;

const STATE_LABELS: Record<CardStateName, { emoji: string; label: string }> = {
  queued: { emoji: ":hourglass_flowing_sand:", label: "Starting" },
  working: { emoji: ":hammer_and_wrench:", label: "Working" },
  done: { emoji: ":heavy_check_mark:", label: "Done" },
  failed: { emoji: ":x:", label: "Failed" },
  stopped: { emoji: ":octagonal_sign:", label: "Stopped" },
};

/** The longest text any one part of the card may carry; Slack caps a section at 3000. */
const MAX_STEP_LENGTH = 200;
const MAX_REPO_LABEL_LENGTH = 120;
const MAX_CONTEXT_LINE_LENGTH = 300;
const MAX_FALLBACK_TEXT_LENGTH = 300;

function clamp(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * A title as one line of at most `maxLength` characters, safe as a Slack link label:
 * mrkdwn-escaped (`&`, `<`, `>`), with `|` replaced because a label follows one.
 * Empty when there is none.
 */
export function formatPullRequestTitle(title: string | undefined, maxLength: number): string {
  const flat = (title ?? "").replace(/\s+/g, " ").trim().replace(/\|/g, "¦");
  return escapeMrkdwnText(clamp(flat, maxLength));
}

const PR_LIFECYCLE_LABEL = { open: "open", merged: "merged", closed: "closed" } as const;

export interface RenderedCard {
  /** Also the notification preview and the screen-reader fallback. */
  text: string;
  blocks: Array<Record<string, unknown>>;
}

/**
 * Whether the card should read as working. The step line is the only thing the
 * high-frequency callbacks write, so a step newer than the last state change
 * is what flips a starting card to working.
 */
export function effectiveState(card: CardState, step: CardStep | null): CardStateName {
  if (card.state === "queued" && step && step.at >= card.stateAt) return "working";
  return card.state;
}

function pullRequestRows(card: CardState): Array<[string, CardPullRequest]> {
  return Object.entries(card.prs).sort(([, a], [, b]) => a.seenAt - b.seenAt);
}

/** The pull request the Open PR button goes to: the newest open one, else the newest. */
function primaryPullRequestUrl(rows: Array<[string, CardPullRequest]>): string | undefined {
  const open = rows.filter(([, pr]) => pr.lifecycle === "open");
  return (open.at(-1) ?? rows.at(-1))?.[0];
}

function pullRequestEmoji(pr: CardPullRequest, emoji: CardEmoji): string {
  if (pr.lifecycle === "merged") return emoji.prMerged;
  if (pr.lifecycle === "closed") return emoji.prClosed;
  return pr.isDraft ? emoji.prDraft : emoji.prOpen;
}

function formatPullRequestRow(url: string, pr: CardPullRequest, emoji: CardEmoji): string {
  const title = formatPullRequestTitle(pr.title, PR_ROW_TITLE_MAX_LENGTH);
  const label = `#${pr.number}${title ? ` ${title}` : ""}`;
  const status =
    pr.lifecycle === "open" && pr.isDraft ? "open (draft)" : PR_LIFECYCLE_LABEL[pr.lifecycle];
  // The link label is escaped text; Slack ends a link at the first `>`.
  return `:${pullRequestEmoji(pr, emoji)}: <${url}|${label}>  ${status}`;
}

export function renderCard(
  card: CardState,
  step: CardStep | null,
  webAppUrl: string | undefined,
  emoji: CardEmoji
): RenderedCard {
  const state = effectiveState(card, step);
  const { emoji: stateEmoji, label } = STATE_LABELS[state];
  const repo = escapeMrkdwnText(clamp(card.repoFullName, MAX_REPO_LABEL_LENGTH));
  const rows = pullRequestRows(card);
  const stepText =
    state === "working" && step?.text ? escapeMrkdwnText(clamp(step.text, MAX_STEP_LENGTH)) : "";

  const blocks: Array<Record<string, unknown>> = [
    { type: "section", text: { type: "mrkdwn", text: `${stateEmoji} *${label}*  ·  ${repo}` } },
  ];
  const detail = [
    stepText,
    card.stopRequestedBy ? `Stop requested by <@${card.stopRequestedBy}>` : "",
    `Started by <@${card.requesterSlackId}>`,
    ...card.contextLines.map((line) => clamp(line, MAX_CONTEXT_LINE_LENGTH)),
  ].filter(Boolean);
  for (const line of [detail.slice(0, 2).join("  ·  "), ...detail.slice(2)].filter(Boolean)) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: line }] });
  }

  if (rows.length > 0) {
    const shown = rows.slice(-MAX_PULL_REQUEST_ROWS);
    const lines = shown.map(([url, pr]) => formatPullRequestRow(url, pr, emoji));
    if (rows.length > shown.length)
      lines.push(`_+${rows.length - shown.length} more in the session_`);
    blocks.push({ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } });
  }

  const buttons: Array<Record<string, unknown>> = [];
  if (webAppUrl) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "View session" },
      url: `${webAppUrl}/session/${card.sessionId}`,
      action_id: "view_session",
    });
  }
  const primaryUrl = primaryPullRequestUrl(rows);
  if (primaryUrl) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "Open PR" },
      url: primaryUrl,
      action_id: "open_pr",
    });
  }
  if (isRunning(state)) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "Stop" },
      style: "danger",
      value: card.sessionId,
      action_id: STOP_SESSION_ACTION_ID,
    });
  }
  if (buttons.length > 0) blocks.push({ type: "actions", elements: buttons });

  const text = clamp(
    [`${label}: ${card.repoFullName}`, stepText || undefined].filter(Boolean).join(". "),
    MAX_FALLBACK_TEXT_LENGTH
  );
  return { text, blocks };
}

/**
 * The one emoji the user's message should carry. The turn's own state wins
 * while it is running, failed or stopped; once it is done, the pull
 * requests say how the work stands (open, draft, merged, closed), and a done
 * session with no pull request gets the done emoji.
 */
export function desiredReaction(card: CardState, step: CardStep | null, emoji: CardEmoji): string {
  const state = effectiveState(card, step);
  if (state === "queued" || state === "working") return emoji.working;
  if (state === "failed") return emoji.failed;
  if (state === "stopped") return "octagonal_sign";
  const prs = Object.values(card.prs);
  const open = prs.filter((pr) => pr.lifecycle === "open");
  if (open.length > 0) return open.every((pr) => pr.isDraft) ? emoji.prDraft : emoji.prOpen;
  if (prs.some((pr) => pr.lifecycle === "merged")) return emoji.prMerged;
  if (prs.length > 0) return emoji.prClosed;
  return emoji.done;
}
