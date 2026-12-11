import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { z } from "zod";
import { THREAD_SESSION_TTL_MS } from "../sessions/thread-session-store";
import type { Env } from "../types";

/** An agent question as posted: everything a click or reply needs, so the button value stays an id. */
const askRecordSchema = z.object({
  questionId: z.string().min(1),
  sessionId: z.string().min(1),
  channel: z.string().min(1),
  threadTs: z.string().min(1),
  messageTs: z.string().min(1),
  question: z.string(),
  options: z.array(z.string()),
  allowFreeText: z.boolean(),
  requesterSlackId: z.string().optional(),
});

export type AskRecord = z.infer<typeof askRecordSchema>;

const askKey = (questionId: string) => `ask:${questionId}`;
const openKey = (channel: string, threadTs: string) => `ask-open:${channel}:${threadTs}`;

export async function saveAsk(env: Env, record: AskRecord): Promise<void> {
  const kv = createKvCacheStore(env.SLACK_KV);
  await kv.put(askKey(record.questionId), JSON.stringify(record), { ttlMs: THREAD_SESSION_TTL_MS });
  // A newer question replaces the thread's open one.
  await kv.put(openKey(record.channel, record.threadTs), record.questionId, {
    ttlMs: THREAD_SESSION_TTL_MS,
  });
}

export async function loadAsk(env: Env, questionId: string): Promise<AskRecord | null> {
  const raw = await createKvCacheStore(env.SLACK_KV).get(askKey(questionId), "json");
  const parsed = askRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The thread's open question, if its reply may answer it. */
export async function loadOpenAsk(
  env: Env,
  channel: string,
  threadTs: string
): Promise<AskRecord | null> {
  const questionId = await createKvCacheStore(env.SLACK_KV).get(openKey(channel, threadTs));
  return questionId ? loadAsk(env, questionId) : null;
}

export async function clearOpenAsk(env: Env, record: AskRecord): Promise<void> {
  const kv = createKvCacheStore(env.SLACK_KV);
  if ((await kv.get(openKey(record.channel, record.threadTs))) === record.questionId) {
    await kv.delete(openKey(record.channel, record.threadTs));
  }
}
