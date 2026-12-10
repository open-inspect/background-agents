import { escapeMrkdwnText } from "@open-inspect/shared/slack";
import type { AskRecord } from "./store";

export const ASK_ANSWER_ACTION_ID = "ask_answer";

/** Slack allows 75 characters on a button label; the control plane caps options lower. */
const MAX_SLACK_BUTTON_CHARS = 75;

function questionSection(record: Pick<AskRecord, "question" | "requesterSlackId">) {
  const mention = record.requesterSlackId ? `<@${record.requesterSlackId}> ` : "";
  const quoted = escapeMrkdwnText(record.question)
    .split("\n")
    .map((line) => `>${line}`)
    .join("\n");
  return {
    type: "section",
    text: { type: "mrkdwn", text: `${mention}:raising_hand: *I need your input*\n${quoted}` },
  };
}

/** The question as posted: one button per option, and a hint that a thread reply answers too. */
export function buildAskBlocks(record: AskRecord): unknown[] {
  const blocks: unknown[] = [questionSection(record)];
  if (record.options.length > 0) {
    blocks.push({
      type: "actions",
      block_id: `ask:${record.questionId}`,
      elements: record.options.map((label, index) => ({
        type: "button",
        // Action ids must be unique within a block.
        action_id: `${ASK_ANSWER_ACTION_ID}:${index}`,
        value: `${record.questionId}:${index}`,
        text: { type: "plain_text", text: label.slice(0, MAX_SLACK_BUTTON_CHARS) },
      })),
    });
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: record.allowFreeText
          ? "The session is waiting for your answer. You can also reply in this thread."
          : "The session is waiting for your answer.",
      },
    ],
  });
  return blocks;
}

export function askFallbackText(record: AskRecord): string {
  return `I need your input: ${record.question}`;
}

/** The answered form: buttons gone, who answered and what. */
export function buildAnsweredBlocks(
  record: AskRecord,
  answeredBy: string,
  answer: string
): unknown[] {
  return [
    questionSection(record),
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `:white_check_mark: Answered by <@${answeredBy}>: *${escapeMrkdwnText(answer)}*`,
        },
      ],
    },
  ];
}

export function answeredFallbackText(record: AskRecord, answeredBy: string, answer: string) {
  return `${record.question}\nAnswered by <@${answeredBy}>: ${answer}`;
}
