/**
 * The session card through the worker's real entry points: launching a
 * session, a follow-up in the thread, and stopping it. The same flows with the
 * card off are covered by index.test.ts and stop-session.test.ts.
 */
import { TEST_MODELS } from "@open-inspect/shared/models";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  makeExecutionContext as makeCtx,
  makeSessionEnv,
  mockSlackFetch,
  promptFetchBodies,
  slackApiBodies,
  slackEventRequest,
  slackInteractionRequest,
} from "../test-helpers";
import type * as SlackModule from "@open-inspect/shared/slack";

const { mockVerifySlackSignature, mockRequestClassification } = vi.hoisted(() => ({
  mockVerifySlackSignature: vi.fn(),
  mockRequestClassification: vi.fn(),
}));

vi.mock("../classifier/classify-route", () => ({
  requestSlackClassification: mockRequestClassification,
}));

vi.mock("@open-inspect/shared/slack", async () => {
  const actual = await vi.importActual<typeof SlackModule>("@open-inspect/shared/slack");
  return { ...actual, verifySlackSignature: mockVerifySlackSignature };
});

import app from "../index";
import { clearBotIdentityCache } from "../bot-identity";
import { clearLocalCache } from "../classifier/repos";
import { clearEnvironmentsLocalCache } from "../classifier/environments";
import { STOP_SESSION_ACTION_ID } from "../messages/blocks";
import { finishTurn, lookupRunningTurn, markTurnRunning } from "../sessions/running-turn-store";
import { announceLaunchedSession } from "../sessions/session-launcher";
import { settleRunningTurn } from "../sessions/stop-session";
import { handlePullRequestState } from "./pr-state";
import { applyCardEvent, createSessionCard, loadCard as getCard } from "./update";

const CHANNEL = "C123";
const THREAD = "111.222";
const ACK_TS = "222.333";

type Env = ReturnType<typeof makeSessionEnv>;

async function flush(ctx: ReturnType<typeof makeCtx>) {
  for (const [promise] of ctx.waitUntil.mock.calls) await promise;
}

function stubStop(env: Env) {
  const delegate = env.CONTROL_PLANE.fetch.getMockImplementation()!;
  env.CONTROL_PLANE.fetch.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/stop")) {
      return Response.json({ status: "stopping" });
    }
    return delegate(input, init);
  });
}

/** A running session whose thread has a card, as a launch with the card on leaves it. */
async function seedCardThread(env: Env) {
  await env.SLACK_KV.put(
    `thread:${CHANNEL}:${THREAD}`,
    JSON.stringify({
      sessionId: "session-1",
      repoId: "acme/app",
      repoFullName: "acme/app",
      model: TEST_MODELS.default,
      createdAt: Date.now(),
      sessionCard: true,
    })
  );
  await markTurnRunning(env, CHANNEL, THREAD, {
    sessionId: "session-1",
    messageId: "msg-1",
    card: true,
  });
  await createSessionCard(env, {
    sessionId: "session-1",
    channel: CHANNEL,
    threadTs: THREAD,
    cardTs: ACK_TS,
    originTs: THREAD,
    requesterSlackId: "U123",
    repoFullName: "acme/app",
    contextLines: [],
    messageId: "msg-1",
  });
}

const mention = (text: string, ts: string, threadTs?: string) =>
  slackEventRequest({
    type: "app_mention",
    text,
    user: "U123",
    channel: CHANNEL,
    ts,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });

describe("session card", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearBotIdentityCache();
    clearLocalCache();
    clearEnvironmentsLocalCache();
    mockVerifySlackSignature.mockResolvedValue(true);
    mockRequestClassification.mockResolvedValue({
      ok: true,
      provider: "anthropic",
      model: "anthropic/claude-haiku-4-5",
      output: {
        targetId: "acme/app",
        confidence: "high",
        reasoning: "The request applies to the available repository.",
        alternatives: [],
      },
    });
  });

  describe("launch", () => {
    it("turns the acknowledgement into the card and reacts on the user's message", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv([], { slackDefaults: { sessionCard: true } });
      const ctx = makeCtx();

      await app.fetch(mention("<@B123> fix the auth tests", THREAD), env, ctx);
      await flush(ctx);

      const updates = slackApiBodies(slackFetch, "chat.update");
      expect(updates.at(-1)).toMatchObject({ channel: CHANNEL, ts: ACK_TS });
      const card = JSON.stringify(updates.at(-1)?.blocks);
      expect(card).toContain("*Starting*");
      expect(card).toContain("view_session");
      expect(card).toContain(STOP_SESSION_ACTION_ID);
      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([
        { channel: CHANNEL, timestamp: THREAD, name: "eyes" },
      ]);
      await expect(getCard(env, "session-1")).resolves.toMatchObject({
        cardTs: ACK_TS,
        originTs: THREAD,
        requesterSlackId: "U123",
        state: "queued",
        openTurns: ["msg-1"],
        reaction: "eyes",
      });
      // The Stop control is rendered from the card, so the marker holds no message blocks.
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toEqual({
        sessionId: "session-1",
        messageIds: ["msg-1"],
        card: true,
      });
      slackFetch.mockRestore();
    });

    it("keeps today's acknowledgement and no reaction when the setting is off", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      const ctx = makeCtx();

      await app.fetch(mention("<@B123> fix the auth tests", THREAD), env, ctx);
      await flush(ctx);

      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([]);
      await expect(getCard(env, "session-1")).resolves.toBeNull();
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toMatchObject({
        ack: { ts: ACK_TS },
      });
      slackFetch.mockRestore();
    });
  });

  describe("a card created after the first turn already settled", () => {
    const launch = (env: Parameters<typeof announceLaunchedSession>[0]) =>
      announceLaunchedSession(
        env,
        {
          channel: CHANNEL,
          threadTs: THREAD,
          ackTs: ACK_TS,
          ownerUserId: "U123",
          originTs: THREAD,
          session: {
            sessionId: "session-1",
            messageId: "msg-1",
            sessionDefaults: { model: TEST_MODELS.default },
            differsFromUserDefaults: false,
            repoFullName: "acme/app",
            sessionCard: true,
          },
        },
        vi.fn(),
        "trace-1"
      );
    const settleFirstTurn = (
      env: Parameters<typeof settleRunningTurn>[0],
      result: { success: boolean; error?: string }
    ) =>
      settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        sessionCard: true,
        ...result,
      });

    it.each([
      ["a failed turn", { success: false, error: "Sandbox crashed" }, "failed", "*Failed*"],
      [
        "a stopped turn",
        { success: false, error: "Execution was stopped" },
        "stopped",
        "*Stopped*",
      ],
      ["a finished turn", { success: true }, "done", "*Done*"],
    ] as const)("keeps the outcome of %s", async (_name, result, state, label) => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await settleFirstTurn(env, result);

      await launch(env);

      await expect(getCard(env, "session-1")).resolves.toMatchObject({ state, openTurns: [] });
      expect(JSON.stringify(slackApiBodies(slackFetch, "chat.update").at(-1)?.blocks)).toContain(
        label
      );
      slackFetch.mockRestore();
    });

    it("settles the card when the completion lands between the marker and the card", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      const namespace = (env as unknown as { SESSION_CARD: object }).SESSION_CARD as unknown as {
        get: (id: unknown) => { fetch: (url: string, init?: RequestInit) => Promise<Response> };
      };
      const realGet = namespace.get.bind(namespace);
      let settled = false;
      namespace.get = (id) => {
        const stub = realGet(id);
        return {
          fetch: async (url, init) => {
            if (!settled && JSON.parse(String(init?.body)).op === "create") {
              settled = true;
              await settleFirstTurn(env, { success: false, error: "Sandbox crashed" });
            }
            return stub.fetch(url, init);
          },
        };
      };

      await launch(env);

      expect(settled).toBe(true);
      await expect(getCard(env, "session-1")).resolves.toMatchObject({
        state: "failed",
        openTurns: [],
      });
      slackFetch.mockRestore();
    });

    it("shows a pull request that was reported before the card existed", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await handlePullRequestState(env, {
        sessionId: "session-1",
        channel: CHANNEL,
        threadTs: THREAD,
        pullRequest: {
          number: 42,
          url: "https://github.com/acme/app/pull/42",
          repo: "acme/app",
          title: "Fix it",
          lifecycle: "open",
          isDraft: false,
        },
      });
      expect(slackApiBodies(slackFetch, "chat.update")).toEqual([]);

      await launch(env);

      expect(JSON.stringify(slackApiBodies(slackFetch, "chat.update").at(-1)?.blocks)).toContain(
        "#42 Fix it"
      );
      slackFetch.mockRestore();
    });
  });

  describe("follow-up", () => {
    it("restarts the card quietly: no eyes on the follow-up, no new message", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv([], { prompt: { messageId: "msg-2" } });
      await seedCardThread(env);
      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        success: true,
        sessionCard: true,
      });
      slackFetch.mockClear();
      const ctx = makeCtx();

      await app.fetch(mention("<@B123> also add a test", "333.444", THREAD), env, ctx);
      await flush(ctx);

      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toHaveLength(1);
      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([
        { channel: CHANNEL, timestamp: THREAD, name: "eyes" },
      ]);
      expect(slackApiBodies(slackFetch, "chat.postMessage")).toEqual([]);
      expect(JSON.stringify(slackApiBodies(slackFetch, "chat.update").at(-1)?.blocks)).toContain(
        "*Starting*"
      );
      await expect(getCard(env, "session-1")).resolves.toMatchObject({
        state: "queued",
        openTurns: ["msg-2"],
      });
      slackFetch.mockRestore();
    });
  });

  describe("a follow-up that finishes before it is accepted", () => {
    it("is not added to the card as an open turn", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv([], { prompt: { messageId: "msg-2" } });
      await seedCardThread(env);
      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        success: true,
        sessionCard: true,
      });
      // Its completion arrived first and left a tombstone.
      await finishTurn(env, CHANNEL, THREAD, "session-1", "msg-2", "done");
      const ctx = makeCtx();

      await app.fetch(mention("<@B123> also add a test", "333.444", THREAD), env, ctx);
      await flush(ctx);

      await expect(getCard(env, "session-1")).resolves.toMatchObject({
        state: "done",
        openTurns: [],
      });
      slackFetch.mockRestore();
    });
  });

  describe("completion", () => {
    it.each([
      [true, "done", "*Done*", "white_check_mark"],
      [false, "failed", "*Failed*", "x"],
    ] as const)(
      "settles the card when the turn ends (success: %s)",
      async (success, state, label, emoji) => {
        const slackFetch = mockSlackFetch();
        const env = makeSessionEnv();
        await seedCardThread(env);
        slackFetch.mockClear();

        await settleRunningTurn(env, {
          channel: CHANNEL,
          threadTs: THREAD,
          sessionId: "session-1",
          messageId: "msg-1",
          sessionCard: true,
          success,
        });

        const [update] = slackApiBodies(slackFetch, "chat.update");
        expect(update).toMatchObject({ channel: CHANNEL, ts: ACK_TS });
        expect(JSON.stringify(update.blocks)).toContain(label);
        expect(JSON.stringify(update.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
        expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([
          { channel: CHANNEL, timestamp: THREAD, name: emoji },
        ]);
        expect(slackApiBodies(slackFetch, "reactions.remove")).toEqual([
          { channel: CHANNEL, timestamp: THREAD, name: "eyes" },
        ]);
        await expect(getCard(env, "session-1")).resolves.toMatchObject({ state });
        slackFetch.mockRestore();
      }
    );

    it("keeps a card working while a queued follow-up is still open", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await seedCardThread(env);
      await markTurnRunning(env, CHANNEL, THREAD, { sessionId: "session-1", messageId: "msg-2" });
      await applyCardEvent(env, "session-1", { type: "turn_accepted", messageId: "msg-2" });
      slackFetch.mockClear();

      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        success: true,
        sessionCard: true,
      });

      expect((await getCard(env, "session-1"))?.state).toBe("queued");
      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([]);
      slackFetch.mockRestore();
    });
  });

  describe("stop", () => {
    const clickStop = (user: string) =>
      slackInteractionRequest({
        type: "block_actions",
        user: { id: user },
        channel: { id: CHANNEL },
        message: { ts: ACK_TS, thread_ts: THREAD },
        actions: [{ action_id: STOP_SESSION_ACTION_ID, value: "session-1" }],
      });

    it("shows the request on the card as the clicking user and leaves the run to settle it", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedCardThread(env);
      slackFetch.mockClear();
      const ctx = makeCtx();

      await app.fetch(clickStop("U999"), env, ctx);
      await flush(ctx);

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(update).toMatchObject({ channel: CHANNEL, ts: ACK_TS });
      const rendered = JSON.stringify(update.blocks);
      expect(rendered).toContain("Stop requested by <@U999>");
      expect(rendered).not.toContain("Stopped");
      // Still running until the run's own completion says otherwise.
      expect(rendered).toContain(STOP_SESSION_ACTION_ID);
      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([]);
      expect(slackApiBodies(slackFetch, "chat.postMessage")).toEqual([]);
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.not.toBeNull();
      slackFetch.mockRestore();
    });

    it("the `stop` keyword asks for the stop, shows it on the card and posts no reply", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedCardThread(env);
      slackFetch.mockClear();
      const ctx = makeCtx();

      await app.fetch(mention("<@UBOT> stop", "333.444", THREAD), env, ctx);
      await flush(ctx);

      expect(slackApiBodies(slackFetch, "chat.postMessage")).toEqual([]);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toEqual([]);
      expect(JSON.stringify(slackApiBodies(slackFetch, "chat.update").at(-1)?.blocks)).toContain(
        "Stop requested by <@U123>"
      );
      slackFetch.mockRestore();
    });

    it("the run's stop failure then settles the card as Stopped, keeping who asked", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedCardThread(env);
      const ctx = makeCtx();
      await app.fetch(clickStop("U123"), env, ctx);
      await flush(ctx);
      slackFetch.mockClear();

      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        sessionCard: true,
        success: false,
        error: "Execution was stopped",
      });

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(update.blocks)).toContain("*Stopped*");
      expect(JSON.stringify(update.blocks)).toContain("Stop requested by <@U123>");
      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([
        { channel: CHANNEL, timestamp: THREAD, name: "octagonal_sign" },
      ]);
      slackFetch.mockRestore();
    });

    it("a run that finished anyway settles the card as Done with no stop request left", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedCardThread(env);
      const ctx = makeCtx();
      await app.fetch(clickStop("U123"), env, ctx);
      await flush(ctx);
      slackFetch.mockClear();

      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        sessionCard: true,
        success: true,
      });

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(update.blocks)).toContain("*Done*");
      expect(JSON.stringify(update.blocks)).not.toContain("Stop requested");
      slackFetch.mockRestore();
    });

    it("shows a stop made elsewhere (control plane stop error) as Stopped, not Failed", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await seedCardThread(env);
      slackFetch.mockClear();

      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        sessionCard: true,
        success: false,
        error: "Execution was stopped",
      });

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(update.blocks)).toContain("*Stopped*");
      expect(JSON.stringify(update.blocks)).not.toContain("*Failed*");
      expect(slackApiBodies(slackFetch, "reactions.add")).toEqual([
        { channel: CHANNEL, timestamp: THREAD, name: "octagonal_sign" },
      ]);
      await expect(getCard(env, "session-1")).resolves.toMatchObject({ state: "stopped" });
      slackFetch.mockRestore();
    });

    it("still shows any other failure as Failed", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await seedCardThread(env);

      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        sessionCard: true,
        success: false,
        error: "Sandbox crashed",
      });

      await expect(getCard(env, "session-1")).resolves.toMatchObject({ state: "failed" });
      slackFetch.mockRestore();
    });

    it("re-renders a stale Stop button from the card's state", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedCardThread(env);
      await settleRunningTurn(env, {
        channel: CHANNEL,
        threadTs: THREAD,
        sessionId: "session-1",
        messageId: "msg-1",
        success: true,
        sessionCard: true,
      });
      slackFetch.mockClear();
      const ctx = makeCtx();

      await app.fetch(clickStop("U123"), env, ctx);
      await flush(ctx);

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(update.blocks)).toContain("*Done*");
      expect(JSON.stringify(update.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
      expect(slackApiBodies(slackFetch, "chat.postEphemeral")).toEqual([
        expect.objectContaining({ text: "This session isn't running right now." }),
      ]);
      slackFetch.mockRestore();
    });
  });
});
