import { postEphemeral, updateMessage } from "@open-inspect/shared/slack";
import { buildSettledWorkingMessage } from "../messages/blocks";
import { NOT_RUNNING_MESSAGE, stopRunningTurn } from "../sessions/stop-session";
import type { Env } from "../types";

/** Handle a click on the Stop button of a working message. */
export async function handleStopSessionClick(
  params: {
    sessionId: string;
    channel: string;
    messageTs: string;
    threadTs: string | undefined;
    messageBlocks: Array<Record<string, unknown>> | undefined;
    userId: string;
  },
  env: Env,
  traceId: string | undefined
): Promise<void> {
  const { sessionId, channel, messageTs, userId } = params;
  // The working message is a reply in the thread, so it carries the thread's ts.
  const threadTs = params.threadTs ?? messageTs;
  const tell = (text: string) =>
    postEphemeral(env.SLACK_BOT_TOKEN, channel, userId, text, { thread_ts: threadTs });

  const outcome = await stopRunningTurn(env, {
    channel,
    threadTs,
    userId,
    sessionId,
    requireRunning: true,
    traceId,
  });
  if (outcome.kind === "refused") {
    await tell(outcome.message);
    return;
  }
  if (outcome.kind === "not_running") {
    // Take the stale button off so nobody else clicks it.
    if (params.messageBlocks) {
      const settled = buildSettledWorkingMessage(params.messageBlocks);
      await updateMessage(env.SLACK_BOT_TOKEN, channel, messageTs, settled.text, {
        blocks: settled.blocks,
      });
    }
    await tell(NOT_RUNNING_MESSAGE);
  }
}
