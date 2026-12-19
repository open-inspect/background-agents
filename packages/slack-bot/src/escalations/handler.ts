import { getUserInfo, openView, postEphemeral, updateMessage } from "@open-inspect/shared/slack";
import { createLogger } from "../logger";
import { acquireLock, releaseLock } from "./lock";
import type { BackgroundTaskScheduler, Env, SlackInteractionPayload } from "../types";
import {
  ANSWER_BLOCK_ID,
  ANSWER_CALLBACK,
  ANSWER_INPUT_ID,
  MIN_DECISION_CHARS,
  decisionComment,
  decisionText,
  dispositionFor,
  escalationActionOf,
  parseButtonValue,
  parseRecordedDecision,
  type ButtonValue,
  type EscalationAction,
} from "./core";
import { applyDisposition, commentOnIssue, findLinearUser, readIssue, standing } from "./linear";

const log = createLogger("escalations");

const VERBS: Record<EscalationAction, string> = {
  approve: "Approved",
  answer: "Answered",
  close: "Closed",
};

/** The buttons are inert until the fleet's Linear credentials are set. */
export function escalationsEnabled(env: Env): boolean {
  return Boolean(
    env.FLEET_LINEAR_API_KEY &&
    env.FLEET_LINEAR_CLIENT_ID &&
    env.FLEET_LINEAR_CLIENT_SECRET &&
    env.ESCALATION_LOCK
  );
}

interface Click {
  action: EscalationAction;
  value: ButtonValue;
  userId: string;
  channel: string;
  ts: string;
  /** The message's blocks without its buttons, to keep the question on screen after the decision. */
  settledBlocks: Record<string, unknown>[];
  answer?: string;
}

const messageKey = (channel: string, ts: string) => `esc:msg:${channel}:${ts}`;

function settled(blocks: Record<string, unknown>[] | undefined) {
  return (blocks ?? []).filter((block) => block.type !== "actions");
}

/**
 * Handle an escalation button click or modal submission. Returns the body to answer Slack with, or null
 * when the interaction is not an escalation one (or the buttons are not enabled), so the caller carries on.
 */
export async function handleEscalationInteraction(
  payload: SlackInteractionPayload,
  env: Env,
  token: string,
  schedule: BackgroundTaskScheduler
): Promise<Record<string, unknown> | null> {
  if (!escalationsEnabled(env)) return null;

  if (payload.type === "view_submission" && payload.view?.callback_id === ANSWER_CALLBACK) {
    const text =
      payload.view.state?.values?.[ANSWER_BLOCK_ID]?.[ANSWER_INPUT_ID]?.value?.trim() ?? "";
    if (text.length < MIN_DECISION_CHARS) {
      return {
        response_action: "errors",
        errors: {
          [ANSWER_BLOCK_ID]: `Say what you decide, in at least ${MIN_DECISION_CHARS} characters. A bare "yes" clears nothing.`,
        },
      };
    }
    const meta = parseMetadata(payload.view.private_metadata);
    const userId = payload.user?.id;
    if (meta && userId) {
      schedule(
        (async () => {
          const blocks = await env.SLACK_KV.get(messageKey(meta.channel, meta.ts), "json");
          await decide(env, token, {
            action: "answer",
            value: meta.value,
            userId,
            channel: meta.channel,
            ts: meta.ts,
            settledBlocks: (blocks as Record<string, unknown>[] | null) ?? [],
            answer: text,
          });
        })().catch(logFailure)
      );
    }
    return {};
  }

  if (payload.type !== "block_actions") return null;
  const action = escalationActionOf(payload.actions?.[0]?.action_id);
  if (!action) return null;
  const value = parseButtonValue(payload.actions?.[0]?.value);
  const userId = payload.user?.id;
  const channel = payload.channel?.id;
  const ts = payload.message?.ts;
  if (value && userId && channel && ts) {
    const click: Click = {
      action,
      value,
      userId,
      channel,
      ts,
      settledBlocks: settled(payload.message?.blocks),
    };
    schedule(
      (action === "answer"
        ? openAnswerModal(env, token, click, payload.trigger_id)
        : decide(env, token, click)
      ).catch(logFailure)
    );
  }
  return { ok: true };
}

function logFailure(error: unknown) {
  log.error("escalations.failed", {
    error: error instanceof Error ? error : new Error(String(error)),
  });
}

function parseMetadata(raw: string | undefined) {
  try {
    const meta = JSON.parse(raw ?? "") as { value: ButtonValue; channel: string; ts: string };
    return meta.value?.i && meta.channel && meta.ts ? meta : null;
  } catch {
    return null;
  }
}

const REASONS = {
  gone: "That ticket no longer exists.",
  not_escalated: "Already handled: the ticket is no longer escalated.",
  changed: "The escalation changed since this message. Open the ticket for the new question.",
  answered: "Already handled: someone has already answered it in Linear.",
} as const;

/** Slack user to Linear user: the clicker's Slack email must match an active Linear user. */
async function authorize(env: Env, token: string, click: Click) {
  const info = await getUserInfo(token, click.userId);
  const email = info.ok ? info.user.profile?.email : undefined;
  const person = email ? await findLinearUser(env, email.toLowerCase()) : null;
  if (!person) {
    await tell(
      token,
      click,
      "Only people with an active Linear account under their Slack email can decide this."
    );
  }
  return person;
}

const tell = (token: string, click: Click, text: string) =>
  postEphemeral(token, click.channel, click.userId, text);

async function openAnswerModal(
  env: Env,
  token: string,
  click: Click,
  triggerId: string | undefined
) {
  if (!triggerId) return;
  // Slack's trigger_id lasts three seconds, so the modal opens first; who may decide and whether the
  // escalation still stands are checked on submission, in decide().
  const opened = await openView(token, triggerId, {
    type: "modal",
    callback_id: ANSWER_CALLBACK,
    private_metadata: JSON.stringify({ value: click.value, channel: click.channel, ts: click.ts }),
    title: { type: "plain_text", text: "Answer differently" },
    submit: { type: "plain_text", text: "Send to triage" },
    blocks: [
      {
        type: "input",
        block_id: ANSWER_BLOCK_ID,
        label: { type: "plain_text", text: `Your decision on ${click.value.i}` },
        element: { type: "plain_text_input", action_id: ANSWER_INPUT_ID, multiline: true },
      },
    ],
  });
  if (!opened.ok) {
    await tell(token, click, "That took too long, click again.");
    return;
  }
  await env.SLACK_KV.put(messageKey(click.channel, click.ts), JSON.stringify(click.settledBlocks), {
    expirationTtl: 3600,
  });
}

const today = () => new Date().toISOString().slice(0, 10);

/** Take the buttons off a message whose escalation is already settled, once; a failure is only logged. */
async function settleStale(token: string, click: Click, text: string) {
  const res = await updateMessage(token, click.channel, click.ts, text, {
    blocks: [...click.settledBlocks, { type: "context", elements: [{ type: "mrkdwn", text }] }],
  });
  if (!res.ok) log.warn("escalations.stale_update_failed", { error: res.error });
}

/** Check, take the issue's lock, re-check, write the decision comment then the one issueUpdate, settle the message. */
export async function decide(env: Env, token: string, click: Click): Promise<void> {
  const person = await authorize(env, token, click);
  if (!person) return;
  const stale = async (reason: keyof typeof REASONS) => {
    await tell(token, click, REASONS[reason]);
    await settleStale(token, click, REASONS[reason]);
  };
  const first = await standing(await readIssue(env, click.value.i), click.value);
  if (!first.ok) return stale(first.reason);
  const issueId = first.issue.id;

  if (!(await acquireLock(env, issueId))) {
    await tell(token, click, "Already being handled.");
    return;
  }

  let recorded = false;
  let outcome: { action: EscalationAction; by: string } | null = null;
  try {
    // The first look was taken before the lock: what was decided meanwhile is only visible now.
    const state = await standing(await readIssue(env, click.value.i), click.value);
    if (!state.ok) return await stale(state.reason);

    const existing = state.comments
      .map((c) => parseRecordedDecision(c.body, state.recommendation))
      .find((d) => d !== null);
    let action = click.action;
    if (existing) {
      // A decision of ours is already on the ticket, left by a write that stopped: finish that one.
      action = existing.action;
      recorded = true;
      outcome = { action, by: existing.name };
      await tell(
        token,
        click,
        `A decision was already recorded by ${existing.name} (${existing.date}): ${existing.text.slice(0, 200)}. Finishing its requeue.`
      );
    } else {
      if (action === "approve" && !state.recommendation) {
        await tell(
          token,
          click,
          "This escalation has no recommendation to approve. Answer differently or open the ticket."
        );
        return;
      }
      await commentOnIssue(
        env,
        state.issue.id,
        decisionComment(
          person.name,
          today(),
          decisionText(action, state.recommendation, click.answer ?? "")
        )
      );
      recorded = true;
      outcome = { action, by: `<@${click.userId}>` };
    }
    await applyDisposition(env, state.issue, dispositionFor(action, state.hasSizing));
    const summary = `${VERBS[action]} by ${outcome.by}: <${state.issue.url}|${state.issue.identifier}>`;
    const res = await updateMessage(token, click.channel, click.ts, summary, {
      blocks: [
        ...click.settledBlocks,
        { type: "context", elements: [{ type: "mrkdwn", text: summary }] },
      ],
    });
    if (!res.ok) {
      await tell(
        token,
        click,
        `${summary}. The message could not be updated (${res.error}); its buttons stay until someone clicks them again.`
      );
    }
  } catch (error) {
    await tell(
      token,
      click,
      recorded
        ? "Decision recorded; requeue failed. Click again to retry."
        : "Linear refused the write. Nothing was settled; try again or use Linear."
    );
    throw error;
  } finally {
    await releaseLock(env, issueId).catch(logFailure);
  }
}
