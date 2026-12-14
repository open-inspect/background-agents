import { TEST_MODELS } from "@open-inspect/shared/models";
import { computeHmacHex } from "@open-inspect/shared/auth";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callbacksRouter } from "../callbacks";
import { handleSlackInteraction } from "../interactions/dispatcher";
import { storeThreadSession, closeThreadSession } from "../sessions/thread-session-store";
import { createMockKV, makeExecutionContext } from "../test-helpers";
import type { Env, SlackInteractionPayload } from "../types";
import { buildAskBlocks } from "./blocks";
import { handleAskReply } from "./reply";
import { loadAsk, loadOpenAsk, saveAsk, type AskRecord } from "./store";

const controlPlane = vi.hoisted(() => ({ enrollActor: vi.fn(), sendPrompt: vi.fn() }));
vi.mock("../sessions/control-plane-client", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  enrollActor: controlPlane.enrollActor,
  sendPrompt: controlPlane.sendPrompt,
}));
vi.mock("../user-identity", () => ({
  resolveSlackActorIdentity: vi.fn(async (_token: string, userId: string) => ({
    userId,
    senderLabel: userId,
  })),
}));
vi.mock("../bot-identity", () => ({ getBotIdentity: vi.fn(async () => ({ userId: "UBOT" })) }));

const RECORD: AskRecord = {
  questionId: "q1",
  sessionId: "session-1",
  channel: "C123",
  threadTs: "111.222",
  messageTs: "333.444",
  question: "Migrate the users table too?",
  options: ["Migrate both", "Column only"],
  allowFreeText: true,
  requesterSlackId: "U1",
};

let env: Env;
let slackCalls: Array<{ method: string; body: Record<string, unknown> }>;

function makeEnv(): Env {
  return {
    SLACK_KV: createMockKV() as unknown as KVNamespace,
    SLACK_COMPLETION_QUEUE: { send: vi.fn() } as unknown as Queue,
    CONTROL_PLANE: { fetch: vi.fn() } as unknown as Fetcher,
    DEPLOYMENT_NAME: "test",
    CONTROL_PLANE_URL: "https://control-plane.test",
    WEB_APP_URL: "https://app.test",
    DEFAULT_MODEL: TEST_MODELS.default,
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_SIGNING_SECRET: "signing-secret",
    SERVICE_AUTH_SECRET: "callback-secret",
    LOG_LEVEL: "error",
  };
}

async function mapThread(target: Env) {
  await storeThreadSession(target, "C123", "111.222", {
    sessionId: "session-1",
    repoId: "acme/app",
    repoFullName: "acme/app",
    model: TEST_MODELS.default,
    createdAt: 1,
    teamId: "team-a",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  env = makeEnv();
  slackCalls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    slackCalls.push({ method: url.split("/").pop() ?? "", body });
    return Response.json({ ok: true, ts: "333.444", channel: "C123", message_ts: "9.9" });
  });
  controlPlane.enrollActor.mockResolvedValue("enrolled");
  controlPlane.sendPrompt.mockResolvedValue({ ok: true, data: { messageId: "m2" } });
});

const slack = (method: string) => slackCalls.filter((call) => call.method === method);

function click(user: string, index: number, questionId = "q1") {
  return {
    type: "block_actions",
    user: { id: user },
    channel: { id: "C123" },
    message: { ts: "333.444", thread_ts: "111.222" },
    actions: [
      {
        action_id: `ask_answer:${index}`,
        block_id: `ask:${questionId}`,
        value: `${questionId}:${index}`,
      },
    ],
  } satisfies SlackInteractionPayload;
}

describe("question message", () => {
  it("mentions the requester, has one button per option, and hints that a reply answers", () => {
    const blocks = buildAskBlocks(RECORD) as Array<Record<string, any>>;

    expect(blocks[0].text.text).toContain("<@U1>");
    expect(blocks[0].text.text).toContain("Migrate the users table too?");
    expect(blocks[1].elements.map((e: any) => e.text.text)).toEqual([
      "Migrate both",
      "Column only",
    ]);
    expect(blocks[1].elements.map((e: any) => e.action_id)).toEqual([
      "ask_answer:0",
      "ask_answer:1",
    ]);
    expect(blocks[1].elements.map((e: any) => e.value)).toEqual(["q1:0", "q1:1"]);
    expect(JSON.stringify(blocks[2])).toContain("reply in this thread");
  });

  it("drops the reply hint when free text is off", () => {
    const blocks = buildAskBlocks({ ...RECORD, allowFreeText: false });
    expect(JSON.stringify(blocks)).not.toContain("reply in this thread");
  });
});

describe("POST /callbacks/ask", () => {
  async function post(overrides: Record<string, unknown> = {}, secret = "callback-secret") {
    const data = {
      kind: "slack.ask",
      sessionId: "session-1",
      questionId: "q1",
      question: RECORD.question,
      options: RECORD.options,
      allowFreeText: true,
      requesterSlackId: "U1",
      timestamp: Date.now(),
      context: { channel: "C123", threadTs: "111.222" },
      ...overrides,
    };
    const app = new Hono<{ Bindings: Env }>();
    app.route("/callbacks", callbacksRouter);
    return app.request(
      "/callbacks/ask",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          signature: await computeHmacHex(JSON.stringify(data), secret),
        }),
      },
      env,
      makeExecutionContext()
    );
  }

  it("posts into the thread, records the question and its open pointer", async () => {
    await mapThread(env);

    const response = await post();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, messageTs: "333.444" });
    const [posted] = slack("chat.postMessage");
    expect(posted.body).toMatchObject({ channel: "C123", thread_ts: "111.222" });
    expect(JSON.stringify(posted.body.blocks)).toContain("ask_answer:0");
    expect(await loadAsk(env, "q1")).toMatchObject({
      messageTs: "333.444",
      requesterSlackId: "U1",
    });
    expect((await loadOpenAsk(env, "C123", "111.222"))?.questionId).toBe("q1");
  });

  it("rejects a body signed with the wrong key", async () => {
    const response = await post({}, "other-secret");
    expect(response.status).toBe(401);
    expect(slack("chat.postMessage")).toHaveLength(0);
  });

  it("refuses to post into a closed thread", async () => {
    await mapThread(env);
    await closeThreadSession(env, "C123", "111.222", "session-1");

    const response = await post();

    expect(response.status).toBe(409);
    expect(slack("chat.postMessage")).toHaveLength(0);
  });

  it("a newer question replaces the thread's open one", async () => {
    await mapThread(env);
    await post();
    await post({ questionId: "q2" });

    expect((await loadOpenAsk(env, "C123", "111.222"))?.questionId).toBe("q2");
  });
});

describe("answering by button", () => {
  beforeEach(async () => {
    await mapThread(env);
    await saveAsk(env, RECORD);
  });

  it("sends the option as the answer and shows who answered, without buttons", async () => {
    await handleSlackInteraction(click("U2", 1), env, "trace", vi.fn());

    expect(controlPlane.enrollActor).toHaveBeenCalled();
    expect(controlPlane.sendPrompt).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        sessionId: "session-1",
        content: "Column only",
        authorId: "slack:U2",
        answersQuestionId: "q1",
        callbackContext: expect.objectContaining({ channel: "C123", threadTs: "111.222" }),
      })
    );
    const [update] = slack("chat.update");
    expect(update.body).toMatchObject({ channel: "C123", ts: "333.444" });
    const blocks = JSON.stringify(update.body.blocks);
    expect(blocks).toContain("Answered by <@U2>");
    expect(blocks).toContain("Column only");
    expect(blocks).not.toContain("ask_answer");
    expect(await loadOpenAsk(env, "C123", "111.222")).toBeNull();
  });

  it("a second answer is refused ephemerally and leaves the message alone", async () => {
    controlPlane.sendPrompt.mockResolvedValue({ ok: false, reason: "question_answered" });

    await handleSlackInteraction(click("U3", 0), env, "trace", vi.fn());

    expect(slack("chat.update")).toHaveLength(0);
    const [ephemeral] = slack("chat.postEphemeral");
    expect(ephemeral.body).toMatchObject({ user: "U3" });
    expect(String(ephemeral.body.text)).toContain("already answered");
  });

  it("refuses a user the control plane does not authorize", async () => {
    controlPlane.sendPrompt.mockResolvedValue({ ok: false, reason: "forbidden" });

    await handleSlackInteraction(click("U9", 0), env, "trace", vi.fn());

    expect(slack("chat.update")).toHaveLength(0);
    expect(String(slack("chat.postEphemeral")[0].body.text)).toContain("collaborators");
  });

  it("refuses a user who cannot be enrolled without sending a prompt", async () => {
    controlPlane.enrollActor.mockResolvedValue("admission_denied");

    await handleSlackInteraction(click("U9", 0), env, "trace", vi.fn());

    expect(controlPlane.sendPrompt).not.toHaveBeenCalled();
    expect(slack("chat.postEphemeral")).toHaveLength(1);
  });

  it("ignores a button value naming an option the question does not have", async () => {
    await handleSlackInteraction(click("U2", 7), env, "trace", vi.fn());
    expect(controlPlane.sendPrompt).not.toHaveBeenCalled();
  });
});

describe("answering by thread reply", () => {
  const reply = (overrides: Record<string, unknown> = {}) => ({
    type: "message",
    text: "Do both, but keep the old column",
    user: "U1",
    channel: "C123",
    ts: "555.666",
    thread_ts: "111.222",
    ...overrides,
  });

  beforeEach(async () => {
    await mapThread(env);
    await saveAsk(env, RECORD);
  });

  it("takes the reply as the answer and updates the question", async () => {
    expect(await handleAskReply(reply(), env, "trace")).toBe(true);

    expect(controlPlane.sendPrompt).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        content: "Do both, but keep the old column",
        answersQuestionId: "q1",
        callbackContext: expect.objectContaining({ reactionMessageTs: "555.666" }),
      })
    );
    expect(JSON.stringify(slack("chat.update")[0].body.blocks)).toContain("Answered by <@U1>");
  });

  it("does not take a reply once the question is answered", async () => {
    await handleAskReply(reply(), env, "trace");
    controlPlane.sendPrompt.mockClear();

    expect(await handleAskReply(reply({ ts: "777.888" }), env, "trace")).toBe(false);
    expect(controlPlane.sendPrompt).not.toHaveBeenCalled();
  });

  it("ignores replies elsewhere, edits, and questions that disallow free text", async () => {
    expect(await handleAskReply(reply({ thread_ts: "999.000" }), env, "trace")).toBe(false);
    expect(await handleAskReply(reply({ subtype: "message_changed" }), env, "trace")).toBe(false);
    expect(await handleAskReply(reply({ thread_ts: undefined }), env, "trace")).toBe(false);
    await saveAsk(env, { ...RECORD, questionId: "q2", allowFreeText: false });
    expect(await handleAskReply(reply(), env, "trace")).toBe(false);
    expect(controlPlane.sendPrompt).not.toHaveBeenCalled();
  });

  it("leaves a reply that mentions the bot to its app_mention copy", async () => {
    expect(await handleAskReply(reply({ text: "<@UBOT> both" }), env, "trace")).toBe(false);
    expect(
      await handleAskReply(reply({ type: "app_mention", text: "<@UBOT> both" }), env, "trace")
    ).toBe(true);
    expect(controlPlane.sendPrompt).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ content: "both" })
    );
  });

  it("refuses a reply from someone the control plane does not authorize", async () => {
    controlPlane.sendPrompt.mockResolvedValue({ ok: false, reason: "forbidden" });

    expect(await handleAskReply(reply({ user: "U9" }), env, "trace")).toBe(true);

    expect(slack("chat.update")).toHaveLength(0);
    expect(slack("chat.postEphemeral")[0].body).toMatchObject({ user: "U9" });
  });
});
