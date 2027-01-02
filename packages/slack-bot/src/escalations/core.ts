/**
 * Pure rules for fleet escalation buttons: ids, the recommendation hash, the decision comment and
 * which queue a click sends the ticket to. The buttons are posted by the fleet's escalation script,
 * which computes the same hash; keep the two in step.
 */

export const ACTION_APPROVE = "esc:approve";
export const ACTION_ANSWER = "esc:answer";
export const ACTION_CLOSE = "esc:close";
export const ANSWER_CALLBACK = "esc_answer";
export const ANSWER_BLOCK_ID = "esc_answer_block";
export const ANSWER_INPUT_ID = "esc_answer_input";

export const ESCALATED_LABEL = "agent-escalated";
export const SIZED_MARKER = "Sized by the triage-ticket automation";
export const DESCRIPTION_SOURCE = "description";
export const ESCALATION_KIND_MARKER = "\nEscalation kind: ";

/** A bare "yes" clears no gate: a decision names what it settles. */
export const MIN_DECISION_CHARS = 15;

const CLOSE_PREFIX = "close, not to be built.";

export type EscalationAction = "approve" | "answer" | "close";

export interface ButtonValue {
  /** Linear identifier, e.g. COD-123. */
  i: string;
  /** Hash of the recommendation the message showed. */
  h: string;
  /** Id of the escalation comment the message was posted for, or "description" for a ticket filed escalated. */
  c: string;
}

export function escalationActionOf(actionId: string | undefined): EscalationAction | null {
  switch (actionId) {
    case ACTION_APPROVE:
      return "approve";
    case ACTION_ANSWER:
      return "answer";
    case ACTION_CLOSE:
      return "close";
    default:
      return null;
  }
}

export function parseButtonValue(raw: string | undefined): ButtonValue | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ButtonValue>;
    if (
      typeof parsed.i === "string" &&
      parsed.i &&
      typeof parsed.h === "string" &&
      typeof parsed.c === "string" &&
      parsed.c
    ) {
      return { i: parsed.i, h: parsed.h, c: parsed.c };
    }
  } catch {
    // fall through
  }
  return null;
}

/** The last `Recommendation:` line of an escalation, trimmed; "" when it has none or a stub. */
export function extractRecommendation(body: string): string {
  const lines = body.split("\n").filter((line) => line.startsWith("Recommendation:"));
  const rec = (lines.at(-1) ?? "").slice("Recommendation:".length).trim();
  return rec.length >= MIN_DECISION_CHARS ? rec : "";
}

export async function recommendationHash(recommendation: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(recommendation));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/** The line `shared/gates.md` accepts from the one Slack-decisions app. */
export function decisionComment(name: string, date: string, text: string): string {
  return `Decision (${name}, ${date}, via Slack): ${text.trim()}`;
}

export type Disposition = "requeue-implementer" | "requeue-triage" | "close-canceled";

/** What each button does to the ticket, as the plugin's escalation-disposition does. */
export function dispositionFor(action: EscalationAction, hasSizing: boolean): Disposition {
  if (action === "close") return "close-canceled";
  if (action === "approve" && hasSizing) return "requeue-implementer";
  return "requeue-triage";
}

export function decisionText(action: EscalationAction, recommendation: string, answer: string) {
  if (action === "approve") return recommendation;
  if (action === "answer") return answer;
  return `${CLOSE_PREFIX} ${recommendation || "Closed from Slack."}`;
}

export interface RecordedDecision {
  name: string;
  date: string;
  action: EscalationAction;
  text: string;
}

const RECORDED_DECISION = /^Decision \((.+), (\d{4}-\d{2}-\d{2}), via Slack\): ([\s\S]*)$/;

/** A decision this app already wrote, read back: who, when, and which button it came from. */
export function parseRecordedDecision(
  body: string,
  recommendation: string
): RecordedDecision | null {
  const match = RECORDED_DECISION.exec(body);
  if (!match) return null;
  const [, name, date, text] = match;
  const action: EscalationAction = text.startsWith(CLOSE_PREFIX)
    ? "close"
    : recommendation && text === recommendation
      ? "approve"
      : "answer";
  return { name, date, action, text };
}
