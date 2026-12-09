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
} from "./test-helpers";
import type * as SlackModule from "@open-inspect/shared/slack";

const { mockVerifySlackSignature, mockRequestClassification } = vi.hoisted(() => ({
  mockVerifySlackSignature: vi.fn(),
  mockRequestClassification: vi.fn(),
}));

vi.mock("./classifier/classify-route", () => ({
  requestSlackClassification: mockRequestClassification,
}));

vi.mock("@open-inspect/shared/slack", async () => {
  const actual = await vi.importActual<typeof SlackModule>("@open-inspect/shared/slack");
  return { ...actual, verifySlackSignature: mockVerifySlackSignature };
});

import app from "./index";
import { clearBotIdentityCache } from "./bot-identity";
import { clearLocalCache } from "./classifier/repos";
import { clearEnvironmentsLocalCache } from "./classifier/environments";
import { buildWorkingMessage, STOP_SESSION_ACTION_ID } from "./messages/blocks";
import { isStopRequested, lookupRunningTurn, markTurnRunning } from "./sessions/running-turn-store";
import { announceLaunchedSession } from "./sessions/session-launcher";
import { settleRunningTurn } from "./sessions/stop-session";

const CHANNEL = "C123";
const THREAD = "111.222";
const ACK_TS = "222.333";

type Env = ReturnType<typeof makeSessionEnv>;

/** Answer `/sessions/:id/stop` with `status`, delegating every other request to the env's stub. */
function stubStop(env: Env, status = 200) {
  const delegate = env.CONTROL_PLANE.fetch.getMockImplementation()!;
  env.CONTROL_PLANE.fetch.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/stop")) {
      return Response.json(status === 200 ? { status: "stopping" } : { error: "no" }, { status });
    }
    return delegate(input, init);
  });
}

function stopCalls(env: Env) {
  return env.CONTROL_PLANE.fetch.mock.calls
    .filter(([input]) => new URL(String(input)).pathname.endsWith("/stop"))
    .map(([input, init]) => ({
      url: new URL(String(input)),
      method: init?.method,
      actor: new Headers(init?.headers).get("X-OpenInspect-Actor"),
    }));
}

async function seedThread(env: Env, options: { running: boolean }) {
  await env.SLACK_KV.put(
    `thread:${CHANNEL}:${THREAD}`,
    JSON.stringify({
      sessionId: "session-1",
      repoId: "acme/app",
      repoFullName: "acme/app",
      model: TEST_MODELS.default,
      createdAt: Date.now(),
    })
  );
  if (options.running) {
    const ack = buildWorkingMessage({
      sessionId: "session-1",
      webAppUrl: "https://app.test",
      running: true,
    });
    await markTurnRunning(env, CHANNEL, THREAD, {
      sessionId: "session-1",
      messageId: "msg-1",
      ack: { ts: ACK_TS, blocks: ack.blocks },
    });
  }
}

function clickStop(user: string, blocks?: Array<Record<string, unknown>>) {
  return slackInteractionRequest({
    type: "block_actions",
    user: { id: user },
    channel: { id: CHANNEL },
    message: { ts: ACK_TS, thread_ts: THREAD, ...(blocks ? { blocks } : {}) },
    actions: [{ action_id: STOP_SESSION_ACTION_ID, value: "session-1" }],
  });
}

function completion(messageId: string) {
  return { channel: CHANNEL, threadTs: THREAD, sessionId: "session-1", messageId, success: true };
}

async function flush(ctx: ReturnType<typeof makeCtx>) {
  for (const [promise] of ctx.waitUntil.mock.calls) await promise;
}

describe("stopping a session from Slack", () => {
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

  describe("Stop button", () => {
    it("stops the session as the clicking user and records the request on the message", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      expect((await app.fetch(clickStop("U123"), env, ctx)).status).toBe(200);
      await flush(ctx);

      const [call] = stopCalls(env);
      expect(stopCalls(env)).toHaveLength(1);
      expect(call.method).toBe("POST");
      expect(call.url.pathname).toBe("/sessions/session-1/stop");
      expect(call.url.searchParams.get("channel")).toBe(`slack:${CHANNEL}`);
      expect(call.actor).toBe("slack:U123");

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(update).toMatchObject({ channel: CHANNEL, ts: ACK_TS });
      expect(JSON.stringify(update.blocks)).toContain("Stop requested by <@U123>");
      // Only the turn settling takes the button off; a stop may have found nothing to stop.
      expect(JSON.stringify(update.blocks)).toContain(STOP_SESSION_ACTION_ID);
      expect(slackApiBodies(slackFetch, "chat.postEphemeral")).toEqual([]);
      // The turn's own completion settles the marker, and the notice is kept in its blocks.
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toMatchObject({
        sessionId: "session-1",
        messageIds: ["msg-1"],
        ack: { ts: ACK_TS },
      });
      slackFetch.mockRestore();
    });

    it("notes the stop request before calling the control plane", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      const delegate = env.CONTROL_PLANE.fetch.getMockImplementation()!;
      let notedAtStop: boolean | undefined;
      env.CONTROL_PLANE.fetch.mockImplementation(async (input, init) => {
        if (new URL(String(input)).pathname.endsWith("/stop")) {
          notedAtStop = await isStopRequested(env, "session-1", "msg-1");
          return Response.json({ status: "stopping" });
        }
        return delegate(input, init);
      });
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(clickStop("U123"), env, ctx);
      await flush(ctx);

      expect(notedAtStop).toBe(true);
      slackFetch.mockRestore();
    });

    it("does not bring back a marker for a turn that settled during the stop", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      const delegate = env.CONTROL_PLANE.fetch.getMockImplementation()!;
      env.CONTROL_PLANE.fetch.mockImplementation(async (input, init) => {
        if (new URL(String(input)).pathname.endsWith("/stop")) {
          // The turn completes while the stop request is in flight.
          await settleRunningTurn(env, completion("msg-1"));
          return Response.json({ status: "stopping" });
        }
        return delegate(input, init);
      });
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(clickStop("U123"), env, ctx);
      await flush(ctx);

      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toBeNull();
      expect(JSON.stringify(slackApiBodies(slackFetch, "chat.update"))).not.toContain(
        "Stop requested"
      );
      slackFetch.mockRestore();
    });

    it("refuses a user the control plane does not allow, with an ephemeral message", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env, 403);
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(clickStop("U999"), env, ctx);
      await flush(ctx);

      expect(stopCalls(env).map((call) => call.actor)).toEqual(["slack:U999"]);
      expect(slackApiBodies(slackFetch, "chat.postEphemeral")).toEqual([
        expect.objectContaining({
          channel: CHANNEL,
          user: "U999",
          thread_ts: THREAD,
          text: "You don't have permission to stop this session.",
        }),
      ]);
      expect(slackApiBodies(slackFetch, "chat.update")).toEqual([]);
      // A refused stop leaves no stop request behind.
      await expect(isStopRequested(env, "session-1", "msg-1")).resolves.toBe(false);
      // Nothing was stopped, so the session is still marked running.
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.not.toBeNull();
      slackFetch.mockRestore();
    });

    it("does not call stop for a session that is not running and removes the stale button", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: false });
      const ctx = makeCtx();
      const { blocks } = buildWorkingMessage({
        sessionId: "session-1",
        webAppUrl: "https://app.test",
        running: true,
      });

      await app.fetch(clickStop("U123", blocks), env, ctx);
      await flush(ctx);

      expect(stopCalls(env)).toEqual([]);
      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(update.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
      expect(slackApiBodies(slackFetch, "chat.postEphemeral")).toEqual([
        expect.objectContaining({ user: "U123", text: "This session isn't running right now." }),
      ]);
      slackFetch.mockRestore();
    });

    it("ignores a button that names a different session than the thread's running one", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: true });
      const ctx = makeCtx();
      const request = slackInteractionRequest({
        type: "block_actions",
        user: { id: "U123" },
        channel: { id: CHANNEL },
        message: { ts: ACK_TS, thread_ts: THREAD },
        actions: [{ action_id: STOP_SESSION_ACTION_ID, value: "other-session" }],
      });

      await app.fetch(request, env, ctx);
      await flush(ctx);

      expect(stopCalls(env)).toEqual([]);
      slackFetch.mockRestore();
    });
  });

  describe("stop keyword", () => {
    const reply = (text: string) =>
      slackEventRequest({
        type: "app_mention",
        text,
        user: "U123",
        channel: CHANNEL,
        ts: "333.444",
        thread_ts: THREAD,
      });

    it.each(["<@UBOT> stop", "<@UBOT>   Stop  ", "<@UBOT> STOP"])(
      "stops a running session instead of queueing a prompt for %j",
      async (text) => {
        const slackFetch = mockSlackFetch();
        const env = makeSessionEnv();
        stubStop(env);
        await seedThread(env, { running: true });
        const ctx = makeCtx();

        await app.fetch(reply(text), env, ctx);
        await flush(ctx);

        expect(stopCalls(env).map((call) => [call.url.pathname, call.actor])).toEqual([
          ["/sessions/session-1/stop", "slack:U123"],
        ]);
        expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toEqual([]);
        expect(slackApiBodies(slackFetch, "chat.postMessage")).toEqual([
          expect.objectContaining({
            channel: CHANNEL,
            thread_ts: THREAD,
            text: "Stop requested by <@U123>.",
          }),
        ]);
        slackFetch.mockRestore();
      }
    );

    it("refuses an unauthorized user ephemerally and sends no prompt", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env, 403);
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(reply("<@UBOT> stop"), env, ctx);
      await flush(ctx);

      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toEqual([]);
      expect(slackApiBodies(slackFetch, "chat.postEphemeral")).toEqual([
        expect.objectContaining({
          user: "U123",
          text: "You don't have permission to stop this session.",
        }),
      ]);
      expect(slackApiBodies(slackFetch, "chat.postMessage")).toEqual([]);
      slackFetch.mockRestore();
    });

    it("stops the thread's session even when no running marker exists", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: false });
      const ctx = makeCtx();

      await app.fetch(reply("<@UBOT> stop"), env, ctx);
      await flush(ctx);

      expect(stopCalls(env).map((call) => call.url.pathname)).toEqual(["/sessions/session-1/stop"]);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toEqual([]);
      expect(slackApiBodies(slackFetch, "chat.postMessage")).toEqual([
        expect.objectContaining({ text: "Stop requested by <@U123>." }),
      ]);
      slackFetch.mockRestore();
    });

    it("stops an unmentioned DM `stop` even when the bot identity cannot be resolved", async () => {
      const slackFetch = mockSlackFetch();
      const base = slackFetch.getMockImplementation()!;
      slackFetch.mockImplementation(async (input, init) =>
        String(input).includes("auth.test")
          ? Response.json({ ok: false, error: "invalid_auth" })
          : base(input, init)
      );
      const env = makeSessionEnv();
      stubStop(env);
      await env.SLACK_KV.put(
        `thread:D123:${THREAD}`,
        JSON.stringify({
          sessionId: "session-1",
          repoId: "acme/app",
          repoFullName: "acme/app",
          model: TEST_MODELS.default,
          createdAt: Date.now(),
        })
      );
      const ctx = makeCtx();

      await app.fetch(
        slackEventRequest({
          type: "message",
          channel_type: "im",
          text: "stop",
          user: "U123",
          channel: "D123",
          ts: "333.444",
          thread_ts: THREAD,
        }),
        env,
        ctx
      );
      await flush(ctx);

      expect(stopCalls(env)).toHaveLength(1);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toEqual([]);
      slackFetch.mockRestore();
    });

    it("treats a mention it cannot resolve as the bot as a prompt, not a stop", async () => {
      const slackFetch = mockSlackFetch();
      const base = slackFetch.getMockImplementation()!;
      slackFetch.mockImplementation(async (input, init) =>
        String(input).includes("auth.test")
          ? Response.json({ ok: false, error: "invalid_auth" })
          : base(input, init)
      );
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: false });
      const ctx = makeCtx();

      await app.fetch(reply("<@UBOT> stop"), env, ctx);
      await flush(ctx);

      expect(stopCalls(env)).toEqual([]);
      slackFetch.mockRestore();
    });

    it("stops after two follow-ups raced and left the marker unreliable", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv([], { prompt: [{ messageId: "m1" }, { messageId: "m2" }] });
      stubStop(env);
      await seedThread(env, { running: false });
      const followUp = async (text: string, ts: string) => {
        const ctx = makeCtx();
        await app.fetch(
          slackEventRequest({
            type: "app_mention",
            text,
            user: "U123",
            channel: CHANNEL,
            ts,
            thread_ts: THREAD,
          }),
          env,
          ctx
        );
        await flush(ctx);
      };

      await Promise.all([
        followUp("<@UBOT> first change", "333.444"),
        followUp("<@UBOT> second change", "333.555"),
      ]);
      await followUp("<@UBOT> stop", "333.666");

      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toHaveLength(2);
      expect(stopCalls(env)).toHaveLength(1);
      slackFetch.mockRestore();
    });

    it("does not treat a message with inline flags as `stop`", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(reply("<@UBOT> !model not-a-real-model stop"), env, ctx);
      await flush(ctx);

      expect(stopCalls(env)).toEqual([]);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toEqual([]);
      slackFetch.mockRestore();
    });

    it("does not treat `stop` with another user mentioned as the keyword", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(reply("<@UBOT> <@U777> stop"), env, ctx);
      await flush(ctx);

      expect(stopCalls(env)).toEqual([]);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toHaveLength(1);
      slackFetch.mockRestore();
    });

    it("only matches the whole message", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: true });
      const ctx = makeCtx();

      await app.fetch(reply("<@UBOT> stop touching the config"), env, ctx);
      await flush(ctx);

      expect(stopCalls(env)).toEqual([]);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toHaveLength(1);
      slackFetch.mockRestore();
    });
  });

  describe("running marker", () => {
    it("offers Stop on a newly launched session's message and records the turn", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      const ctx = makeCtx();

      await app.fetch(
        slackEventRequest({
          type: "app_mention",
          text: "<@UBOT> fix the auth tests",
          user: "U123",
          channel: CHANNEL,
          ts: THREAD,
        }),
        env,
        ctx
      );
      await flush(ctx);

      const updates = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(updates)).toContain(STOP_SESSION_ACTION_ID);
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toMatchObject({
        sessionId: "session-1",
        messageIds: ["msg-1"],
        ack: { ts: ACK_TS },
      });
      slackFetch.mockRestore();
    });

    it("still makes a launch stoppable when its acknowledgement could not be posted", async () => {
      const slackFetch = mockSlackFetch();
      const base = slackFetch.getMockImplementation()!;
      let failedFirstPost = false;
      slackFetch.mockImplementation(async (input, init) => {
        if (String(input).includes("chat.postMessage") && !failedFirstPost) {
          failedFirstPost = true;
          return Response.json({ ok: false, error: "channel_not_found" });
        }
        return base(input, init);
      });
      const env = makeSessionEnv();
      stubStop(env);
      const launchCtx = makeCtx();

      await app.fetch(
        slackEventRequest({
          type: "app_mention",
          text: "<@UBOT> fix the auth tests",
          user: "U123",
          channel: CHANNEL,
          ts: THREAD,
        }),
        env,
        launchCtx
      );
      await flush(launchCtx);

      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toEqual({
        sessionId: "session-1",
        messageIds: ["msg-1"],
      });

      const stopCtx = makeCtx();
      await app.fetch(
        slackEventRequest({
          type: "app_mention",
          text: "<@UBOT> stop",
          user: "U123",
          channel: CHANNEL,
          ts: "333.444",
          thread_ts: THREAD,
        }),
        env,
        stopCtx
      );
      await flush(stopCtx);

      expect(stopCalls(env)).toHaveLength(1);
      expect(promptFetchBodies(env.CONTROL_PLANE.fetch)).toHaveLength(1);
      slackFetch.mockRestore();
    });

    it("takes the Stop button off the message when the turn completes", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await seedThread(env, { running: true });

      await settleRunningTurn(env, completion("msg-1"));

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(update).toMatchObject({ channel: CHANNEL, ts: ACK_TS });
      expect(JSON.stringify(update.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
      expect(JSON.stringify(update.blocks)).toContain("view_session");
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toBeNull();
      slackFetch.mockRestore();
    });

    it("keeps a queued follow-up stoppable when an earlier message completes", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await seedThread(env, { running: true });
      await markTurnRunning(env, CHANNEL, THREAD, { sessionId: "session-1", messageId: "msg-2" });

      await settleRunningTurn(env, completion("msg-1"));

      expect(slackApiBodies(slackFetch, "chat.update")).toEqual([]);
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toMatchObject({
        messageIds: ["msg-2"],
      });
      slackFetch.mockRestore();
    });

    it("records a stop request without guessing which message it stopped", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      stubStop(env);
      await seedThread(env, { running: true });
      await markTurnRunning(env, CHANNEL, THREAD, { sessionId: "session-1", messageId: "msg-2" });
      const ctx = makeCtx();

      await app.fetch(clickStop("U123"), env, ctx);
      await flush(ctx);

      await expect(isStopRequested(env, "session-1", "msg-1")).resolves.toBe(true);
      // Both ids stay until their own completions settle them.
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toMatchObject({
        messageIds: ["msg-1", "msg-2"],
      });
      // Settling the last turn keeps the request notice and drops the button.
      await settleRunningTurn(env, completion("msg-1"));
      await settleRunningTurn(env, completion("msg-2"));
      const updates = slackApiBodies(slackFetch, "chat.update");
      expect(updates).toHaveLength(2);
      expect(JSON.stringify(updates[1].blocks)).toContain("Stop requested by <@U123>");
      expect(JSON.stringify(updates[1].blocks)).not.toContain(STOP_SESSION_ACTION_ID);
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toBeNull();
      slackFetch.mockRestore();
    });

    it("skips a marker written after its completion was already settled", async () => {
      const env = makeSessionEnv();
      await settleRunningTurn(env, completion("msg-1"));

      await expect(
        markTurnRunning(env, CHANNEL, THREAD, { sessionId: "session-1", messageId: "msg-1" })
      ).resolves.toBe(false);
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toBeNull();
      await expect(
        markTurnRunning(env, CHANNEL, THREAD, { sessionId: "session-1", messageId: "msg-2" })
      ).resolves.toBe(true);
    });

    it("offers no Stop button on a launch whose turn already finished", async () => {
      const slackFetch = mockSlackFetch();
      const env = makeSessionEnv();
      await settleRunningTurn(env, completion("msg-1"));

      await announceLaunchedSession(
        env,
        {
          channel: CHANNEL,
          threadTs: THREAD,
          ackTs: ACK_TS,
          ownerUserId: "U123",
          session: {
            sessionId: "session-1",
            messageId: "msg-1",
            sessionDefaults: { model: TEST_MODELS.default },
            differsFromUserDefaults: false,
            repoFullName: "acme/app",
          },
        },
        vi.fn(),
        "trace-1"
      );

      const [update] = slackApiBodies(slackFetch, "chat.update");
      expect(JSON.stringify(update.blocks)).toContain("view_session");
      expect(JSON.stringify(update.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
      await expect(lookupRunningTurn(env, CHANNEL, THREAD)).resolves.toBeNull();
      slackFetch.mockRestore();
    });
  });
});
