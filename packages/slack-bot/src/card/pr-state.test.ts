import type { SlackPullRequestSnapshot } from "@open-inspect/shared/types/session-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  advanceLastPromptTs,
  closeThreadSession,
  lookupThreadSession,
  storeThreadSession,
  THREAD_SESSION_EXTENDED_TTL_MS,
  THREAD_SESSION_TTL_MS,
} from "../sessions/thread-session-store";
import { makeEnv } from "../test-helpers";
import type { Env } from "../types";
import { handlePullRequestState } from "./pr-state";
import { applyCardEvent, createSessionCard, loadCard } from "./update";

const PR: SlackPullRequestSnapshot = {
  number: 42,
  url: "https://github.com/acme/app/pull/42",
  repo: "acme/app",
  title: "Fix it",
  lifecycle: "open",
  isDraft: false,
};

const THREAD = { channel: "C123", threadTs: "111.222" };
const MAPPING = {
  sessionId: "session-1",
  repoId: "acme/app",
  repoFullName: "acme/app",
  model: "m",
  createdAt: 1,
};

function slackStub(options: { failPostOnce?: boolean } = {}) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  let failPost = options.failPostOnce === true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = new URL(String(input)).pathname.split("/").pop() ?? "";
    calls.push([method, JSON.parse(String((init as RequestInit).body))]);
    if (method === "chat.postMessage" && failPost) {
      failPost = false;
      return Response.json({ ok: false, error: "internal_error" });
    }
    return Response.json({ ok: true, channel: "C123", ts: "999.000" });
  });
  return (method: string) => calls.filter(([name]) => name === method).map(([, body]) => body);
}

async function setup() {
  const env = makeEnv() as unknown as Env;
  await storeThreadSession(env, THREAD.channel, THREAD.threadTs, { ...MAPPING, sessionCard: true });
  await createSessionCard(env, {
    sessionId: "session-1",
    ...THREAD,
    cardTs: "222.333",
    originTs: "111.222",
    requesterSlackId: "U123",
    repoFullName: "acme/app",
    contextLines: [],
    messageId: "msg-1",
  });
  await applyCardEvent(env, "session-1", {
    type: "turn_completed",
    messageId: "msg-1",
    success: true,
  });
  return env;
}

function ttlOf(env: Env, key: string): number | undefined {
  const puts = vi.mocked(env.SLACK_KV.put).mock.calls.filter(([name]) => name === key);
  return (puts.at(-1)?.[2] as { expirationTtl?: number } | undefined)?.expirationTtl;
}

function update(env: Env, pullRequest: SlackPullRequestSnapshot) {
  return handlePullRequestState(env, { sessionId: "session-1", pullRequest, ...THREAD });
}

describe("handlePullRequestState", () => {
  let slack: ReturnType<typeof slackStub>;

  beforeEach(() => {
    slack = slackStub();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds a row and the pull request reaction, and posts no message", async () => {
    const env = await setup();
    await update(env, PR);

    expect(JSON.stringify(slack("chat.update").at(-1)?.blocks)).toContain("#42 Fix it");
    expect(slack("reactions.add").at(-1)).toMatchObject({ name: "pr-open" });
    expect(slack("chat.postMessage")).toEqual([]);
  });

  it("announces a merge once, even when two deliveries race", async () => {
    const env = await setup();
    await update(env, PR);
    const { title: _title, ...untitled } = PR;

    await Promise.all([
      update(env, { ...untitled, lifecycle: "merged" }),
      update(env, { ...untitled, lifecycle: "merged" }),
    ]);
    await update(env, { ...untitled, lifecycle: "merged" });

    expect(slack("chat.postMessage")).toEqual([
      expect.objectContaining({
        channel: "C123",
        thread_ts: "111.222",
        text: ":pr-merged: Merged <https://github.com/acme/app/pull/42|#42 Fix it>",
      }),
    ]);
    expect(slack("reactions.add").at(-1)).toMatchObject({ name: "pr-merged" });
  });

  it("gives the claim back when the post fails, so the next event announces the merge", async () => {
    vi.restoreAllMocks();
    slack = slackStub({ failPostOnce: true });
    const env = await setup();

    await update(env, { ...PR, lifecycle: "merged" });
    expect(slack("chat.postMessage")).toHaveLength(1);
    await update(env, { ...PR, lifecycle: "merged" });
    expect(slack("chat.postMessage")).toHaveLength(2);
    await update(env, { ...PR, lifecycle: "merged" });
    expect(slack("chat.postMessage")).toHaveLength(2);
  });

  it("shows a closed pull request without a message", async () => {
    const env = await setup();
    await update(env, PR);
    await update(env, { ...PR, lifecycle: "closed" });
    expect(slack("chat.postMessage")).toEqual([]);
    expect(slack("reactions.add").at(-1)).toMatchObject({ name: "pr-closed" });
    expect((await loadCard(env, "session-1"))?.prs[PR.url].lifecycle).toBe("closed");
  });

  it("ignores a session that has no card", async () => {
    const env = makeEnv() as unknown as Env;
    await update(env, PR);
    expect(slack("chat.postMessage")).toEqual([]);
    expect(slack("chat.update")).toEqual([]);
  });

  describe("the thread mapping's lifetime", () => {
    const key = "thread:C123:111.222";

    it("is 30 days while a pull request is open and back to 7 once none is", async () => {
      const env = await setup();

      await update(env, PR);
      expect(ttlOf(env, key)).toBe(THREAD_SESSION_EXTENDED_TTL_MS / 1000);
      expect((await lookupThreadSession(env, "C123", "111.222"))?.extendedTtl).toBeTypeOf("number");

      await update(env, { ...PR, lifecycle: "merged" });
      expect(ttlOf(env, key)).toBe(THREAD_SESSION_TTL_MS / 1000);
      expect((await lookupThreadSession(env, "C123", "111.222"))?.extendedTtl).toBeUndefined();
    });

    it("survives a follow-up advancing the checkpoint", async () => {
      const env = await setup();
      await update(env, PR);
      await advanceLastPromptTs(env, "C123", "111.222", "999.001");
      expect(ttlOf(env, key)).toBe(THREAD_SESSION_EXTENDED_TTL_MS / 1000);
      expect((await lookupThreadSession(env, "C123", "111.222"))?.lastPromptTs).toBe("999.001");
    });

    it("does not rewrite the mapping for an event that renews nothing, and leaves a closed one alone", async () => {
      const env = await setup();
      await update(env, PR);
      await advanceLastPromptTs(env, "C123", "111.222", "999.001");
      const mappingWrites = () =>
        vi.mocked(env.SLACK_KV.put).mock.calls.filter(([name]) => name === key).length;
      const before = mappingWrites();

      await update(env, { ...PR, isDraft: true });
      expect(mappingWrites()).toBe(before);
      expect((await lookupThreadSession(env, "C123", "111.222"))?.lastPromptTs).toBe("999.001");

      await closeThreadSession(env, "C123", "111.222", "session-1");
      const closedWrites = mappingWrites();
      await update(env, { ...PR, lifecycle: "merged" });
      expect(mappingWrites()).toBe(closedWrites);
      expect((await lookupThreadSession(env, "C123", "111.222"))?.closed).toBe(true);
    });

    it("does not touch another session's mapping", async () => {
      const env = await setup();
      await storeThreadSession(env, "C123", "111.222", { ...MAPPING, sessionId: "session-other" });
      await update(env, PR);
      expect((await lookupThreadSession(env, "C123", "111.222"))?.extendedTtl).toBeUndefined();
    });
  });
});
