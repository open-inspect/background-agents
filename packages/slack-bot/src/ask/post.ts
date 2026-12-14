import { postMessage } from "@open-inspect/shared/slack";
import type { Env } from "../types";
import { askFallbackText, buildAskBlocks } from "./blocks";
import { saveAsk, type AskRecord } from "./store";

/**
 * Post an agent question into its thread and record it for the click and reply paths. This is the
 * seam a session card can later take over: it only needs the record, not the Slack call.
 */
export async function postAsk(
  env: Env,
  ask: Omit<AskRecord, "messageTs">
): Promise<{ ok: true; messageTs: string } | { ok: false; error: string }> {
  const draft: AskRecord = { ...ask, messageTs: "pending" };
  const result = await postMessage(env.SLACK_BOT_TOKEN, ask.channel, askFallbackText(draft), {
    thread_ts: ask.threadTs,
    blocks: buildAskBlocks(draft),
  });
  if (!result.ok) return { ok: false, error: result.error ?? "slack_api_error" };
  await saveAsk(env, { ...ask, messageTs: result.ts });
  return { ok: true, messageTs: result.ts };
}
