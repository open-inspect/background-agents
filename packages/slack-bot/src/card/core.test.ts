import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv } from "../test-helpers";
import {
  CARD_REPOST_INTERVAL_MS,
  SessionCardCore,
  STEP_RENDER_INTERVAL_MS,
  type CardCreateInit,
} from "./core";
import { closeThreadSession, lookupThreadSession } from "../sessions/thread-session-store";
import { createFakeCardStorage } from "./test-support";
import { CARD_OPEN_PR_TTL_MS, CARD_TTL_MS, type CardState } from "./state";
import type { Env } from "../types";

type SlackReply = Record<string, unknown> | { status: number; headers?: Record<string, string> };
type SlackReplyFor =
  SlackReply | ((body: Record<string, unknown>) => SlackReply | Promise<SlackReply>);

/** Answer Slack Web API calls by method name; every call is recorded as `[method, body]`. */
function slackStub(replies: Record<string, SlackReply[] | SlackReplyFor> = {}) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const queues = new Map<string, SlackReply[]>();
  for (const [method, reply] of Object.entries(replies)) {
    if (typeof reply === "function") continue;
    queues.set(method, Array.isArray(reply) ? [...reply] : [reply]);
  }
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = new URL(String(input)).pathname.split("/").pop() ?? "";
    const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
    calls.push([method, body]);
    const dynamic = replies[method];
    if (typeof dynamic === "function") return reply(await dynamic(body));
    const queue = queues.get(method);
    return reply((queue && queue.length > 1 ? queue.shift() : queue?.[0]) ?? undefined);
  });
  function reply(value: SlackReply | undefined) {
    if (value && "status" in value) {
      return new Response("{}", {
        status: value.status as number,
        headers: value.headers as HeadersInit | undefined,
      });
    }
    return Response.json(value ?? { ok: true, channel: "C123", ts: "999.000" });
  }
  const methods = (name: string) => calls.filter(([method]) => method === name).map(([, b]) => b);
  return { calls, methods };
}

const T0 = Date.parse("2026-12-09T20:00:00Z");

const INIT: CardCreateInit = {
  sessionId: "session-1",
  channel: "C123",
  threadTs: "111.222",
  cardTs: "222.333",
  originTs: "111.222",
  requesterSlackId: "U123",
  repoFullName: "acme/app",
  contextLines: [],
  messageId: "msg-1",
};

const PULL_REQUEST = {
  number: 42,
  url: "https://github.com/acme/app/pull/42",
  repo: "acme/app",
  title: "Fix it",
  lifecycle: "open" as const,
  isDraft: false,
};

function setup() {
  const env = makeEnv() as unknown as Env;
  const fake = createFakeCardStorage();
  let nowMs = T0;
  const core = new SessionCardCore(fake.storage, env, () => nowMs);
  return {
    core,
    env,
    fake,
    advance: (ms: number) => {
      nowMs += ms;
    },
    card: () => fake.values.get("card") as CardState | undefined,
  };
}

const stopRequested = { type: "stop_requested" as const, by: "U9" };
const completed = (messageId = "msg-1", success = true) => ({
  type: "turn_completed" as const,
  messageId,
  success,
});

describe("session card core", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("rendering", () => {
    it("renders the card into the acknowledgement and puts eyes on the original message", async () => {
      const slack = slackStub();
      const { core, card } = setup();

      await expect(core.create(INIT)).resolves.toBe(true);

      expect(slack.methods("chat.update")[0]).toMatchObject({ channel: "C123", ts: "222.333" });
      expect(JSON.stringify(slack.methods("chat.update")[0].blocks)).toContain("*Starting*");
      expect(slack.methods("reactions.add")).toEqual([
        { channel: "C123", timestamp: "111.222", name: "eyes" },
      ]);
      expect(card()?.reaction).toBe("eyes");
    });

    it("skips the reaction when the original message is unknown", async () => {
      const slack = slackStub();
      await setup().core.create({ ...INIT, originTs: undefined });
      expect(slack.methods("reactions.add")).toEqual([]);
      expect(slack.methods("chat.update")).toHaveLength(1);
    });

    it("swaps the reaction before rendering, adding the new emoji before removing the old", async () => {
      const slack = slackStub();
      const { core, card } = setup();
      await core.create(INIT);
      slack.calls.length = 0;

      await core.event(completed());

      expect(slack.calls.map(([method, body]) => [method, body.name])).toEqual([
        ["reactions.add", "white_check_mark"],
        ["reactions.remove", "eyes"],
        ["chat.update", undefined],
      ]);
      expect(card()?.reaction).toBe("white_check_mark");
    });

    it("keeps the old emoji recorded when adding the new one fails, and does not remove it", async () => {
      const slack = slackStub({
        "reactions.add": [{ ok: true }, { ok: false, error: "channel_not_found" }],
      });
      const { core, card } = setup();
      await core.create(INIT);
      await core.event(completed());
      expect(slack.methods("reactions.remove")).toEqual([]);
      expect(card()?.reaction).toBe("eyes");
    });

    it("does nothing for a session without a card", async () => {
      const slack = slackStub();
      const { core } = setup();
      await expect(core.event({ type: "turn_accepted", messageId: "m" })).resolves.toBeNull();
      await core.step("Editing a.ts");
      await expect(core.pullRequest(PULL_REQUEST)).resolves.toMatchObject({ card: null });
      expect(slack.calls).toEqual([]);
    });

    it("never throws when Slack is unreachable", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
      const { core } = setup();
      await expect(core.create(INIT)).resolves.toBe(true);
      await expect(core.event(completed())).resolves.not.toBeNull();
    });
  });

  describe("step line", () => {
    it("shows working at once, then edits at most once per window", async () => {
      const slack = slackStub();
      const { core, advance } = setup();
      await core.create(INIT);
      slack.calls.length = 0;

      await core.step("Reading a.ts");
      expect(JSON.stringify(slack.methods("chat.update")[0].blocks)).toContain("Reading a.ts");
      advance(3_000);
      await core.step("Editing b.ts");
      advance(3_000);
      await core.step("Editing c.ts");
      expect(slack.methods("chat.update")).toHaveLength(1);

      advance(STEP_RENDER_INTERVAL_MS);
      await core.step("Running tests");
      expect(slack.methods("chat.update")).toHaveLength(2);
      expect(JSON.stringify(slack.methods("chat.update")[1].blocks)).toContain("Running tests");
    });

    it("flushes a held step on the next heartbeat after the window, not before", async () => {
      const slack = slackStub();
      const { core, advance } = setup();
      await core.create(INIT);
      await core.step("Reading a.ts");
      advance(2_000);
      await core.step("Editing b.ts");
      slack.calls.length = 0;

      advance(3_000);
      await core.step(null);
      expect(slack.methods("chat.update")).toHaveLength(0);
      advance(STEP_RENDER_INTERVAL_MS);
      await core.step(null);
      expect(JSON.stringify(slack.methods("chat.update")[0].blocks)).toContain("Editing b.ts");
    });

    it("never changes a finished card, and ignores a step left over from an earlier turn", async () => {
      const slack = slackStub();
      const { core, advance, card } = setup();
      await core.create(INIT);
      await core.step("Reading old.ts");
      await core.event(completed());
      slack.calls.length = 0;
      await core.step("Editing late.ts");
      expect(slack.calls).toEqual([]);
      expect(card()?.state).toBe("done");

      advance(1_000);
      await core.event({ type: "turn_accepted", messageId: "msg-2" });
      slack.calls.length = 0;
      await core.step(null);
      expect(JSON.stringify(slack.methods("chat.update")[0].blocks)).not.toContain("old.ts");
    });
  });

  describe("rate limiting", () => {
    it("owes a render Slack rate limited to the alarm, and skips step edits meanwhile", async () => {
      const slack = slackStub({
        "chat.update": [{ status: 429, headers: { "retry-after": "5" } }, { ok: true }],
      });
      const { core, fake, advance, card } = setup();
      await core.create(INIT);
      expect(slack.methods("chat.update")).toHaveLength(1);
      // Owed from the end of the backoff, and the alarm is armed for it.
      expect(card()?.dirtyAt).toBe(T0 + 5_000);
      expect(fake.alarm()).toBe(T0 + 5_000);

      await core.step("Reading a.ts");
      expect(slack.methods("chat.update")).toHaveLength(1);

      // A structural change inside the backoff is owed too, without sleeping.
      await core.event(completed());
      expect(slack.methods("chat.update")).toHaveLength(1);
      await core.alarm();
      expect(slack.methods("chat.update")).toHaveLength(1);

      advance(5_000);
      await core.alarm();
      expect(slack.methods("chat.update")).toHaveLength(2);
      expect(JSON.stringify(slack.methods("chat.update")[1].blocks)).toContain("*Done*");
      expect(card()?.dirtyAt).toBeUndefined();
    });

    it("defers a rate limited reaction to the alarm and then completes the swap", async () => {
      const slack = slackStub({
        "reactions.add": [
          { ok: true },
          { status: 429, headers: { "retry-after": "3" } },
          { ok: true },
        ],
      });
      const { core, fake, advance, card } = setup();
      await core.create(INIT);
      await core.event(completed());
      expect(card()).toMatchObject({ reaction: "eyes", dirtyAt: T0 + 3_000 });
      expect(fake.alarm()).toBe(T0 + 3_000);
      expect(slack.methods("reactions.remove")).toEqual([]);

      advance(3_000);
      await core.alarm();
      expect(card()?.reaction).toBe("white_check_mark");
      expect(slack.methods("reactions.remove")).toEqual([
        { channel: "C123", timestamp: "111.222", name: "eyes" },
      ]);
    });

    it("defers a rate limited removal and retries the whole swap", async () => {
      const slack = slackStub({
        "reactions.remove": [{ status: 429, headers: { "retry-after": "2" } }, { ok: true }],
      });
      const { core, advance, card } = setup();
      await core.create(INIT);
      await core.event(completed());
      expect(card()?.reaction).toBe("eyes");
      advance(2_000);
      await core.alarm();
      expect(card()?.reaction).toBe("white_check_mark");
      expect(slack.methods("reactions.add").map((body) => body.name)).toEqual([
        "eyes",
        "white_check_mark",
        "white_check_mark",
      ]);
    });
  });

  describe("a deleted or unreachable card message", () => {
    it("is replaced at the next structural change, no more than once per interval", async () => {
      const slack = slackStub({
        "chat.update": [{ ok: false, error: "message_not_found" }, { ok: true }],
      });
      const { core, advance, card } = setup();
      await core.create(INIT);
      expect(card()?.cardTs).toBeNull();

      await core.event({ type: "turn_accepted", messageId: "msg-2" });
      expect(slack.methods("chat.postMessage")).toEqual([]);
      expect(card()?.dirtyAt).toBe(T0 + CARD_REPOST_INTERVAL_MS);

      advance(CARD_REPOST_INTERVAL_MS);
      await core.alarm();
      expect(slack.methods("chat.postMessage")[0]).toMatchObject({
        channel: "C123",
        thread_ts: "111.222",
      });
      expect(card()?.cardTs).toBe("999.000");
    });

    it("stops rendering when the channel is gone", async () => {
      const slack = slackStub({ "chat.update": { ok: false, error: "is_archived" } });
      const { core, card } = setup();
      await core.create(INIT);
      slack.calls.length = 0;
      await core.event(completed());
      expect(slack.methods("chat.update")).toEqual([]);
      expect(card()?.state).toBe("done");
    });
  });

  describe("custom emoji", () => {
    it("falls back to the standard emoji once when a custom one is unknown, and remembers it", async () => {
      const slack = slackStub({
        "reactions.add": (body) =>
          body.name === "pr-open" ? { ok: false, error: "invalid_name" } : { ok: true },
      });
      const { core, card } = setup();
      await core.create(INIT);
      await core.event(completed());
      slack.calls.length = 0;

      await core.pullRequest(PULL_REQUEST);

      expect(slack.methods("reactions.add").map((body) => body.name)).toEqual([
        "pr-open",
        "large_green_circle",
      ]);
      expect(slack.methods("reactions.remove")).toEqual([
        { channel: "C123", timestamp: "111.222", name: "white_check_mark" },
      ]);
      expect(JSON.stringify(slack.methods("chat.update")[0].blocks)).toContain(
        ":large_green_circle: <https://github.com/acme/app/pull/42|"
      );
      expect(card()?.reaction).toBe("large_green_circle");

      slack.calls.length = 0;
      await core.pullRequest({
        ...PULL_REQUEST,
        number: 43,
        url: "https://github.com/acme/app/pull/43",
      });
      expect(slack.methods("reactions.add")).toEqual([]);
    });

    it("uses the names configured at launch", async () => {
      const slack = slackStub();
      await setup().core.create({ ...INIT, emoji: { working: "hourglass" } });
      expect(slack.methods("reactions.add")).toEqual([
        { channel: "C123", timestamp: "111.222", name: "hourglass" },
      ]);
    });
  });

  describe("concurrent events", () => {
    it("serializes a stop request that arrives while a pull request render is in flight", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gated = false;
      const slack = slackStub({
        "chat.update": async () => {
          if (gated) {
            gated = false;
            await gate;
          }
          return { ok: true };
        },
      });
      const { core, card } = setup();
      await core.create(INIT);
      slack.calls.length = 0;
      gated = true;

      const pullRequest = core.pullRequest(PULL_REQUEST);
      await vi.waitFor(() => expect(slack.methods("chat.update")).toHaveLength(1));
      const stop = core.event(stopRequested);
      // The stop waits its turn: nothing of it has reached Slack while the render is held.
      await Promise.resolve();
      expect(slack.methods("chat.update")).toHaveLength(1);
      release();
      await Promise.all([pullRequest, stop]);

      // Neither write was lost, and the second render showed both.
      expect(card()).toMatchObject({ state: "queued", stopRequestedBy: "U9" });
      expect(Object.keys(card()?.prs ?? {})).toEqual([PULL_REQUEST.url]);
      expect(slack.methods("chat.update")).toHaveLength(2);
      const last = JSON.stringify(slack.methods("chat.update")[1].blocks);
      expect(last).toContain("Stop requested by <@U9>");
      expect(last).toContain("#42");
    });
  });

  describe("a pull request that outruns the card", () => {
    it("is kept without rendering and shows when the card is created", async () => {
      const slack = slackStub();
      const { core, card } = setup();

      await expect(core.pullRequest(PULL_REQUEST)).resolves.toMatchObject({
        card: null,
        changed: false,
        claimedMerge: false,
      });
      expect(slack.calls).toEqual([]);

      await core.create(INIT);
      expect(Object.keys(card()?.prs ?? {})).toEqual([PULL_REQUEST.url]);
      expect(JSON.stringify(slack.methods("chat.update")[0].blocks)).toContain("#42 Fix it");
    });

    it("keeps the latest state per pull request, and does not announce a merge that came first", async () => {
      slackStub();
      const { core, card } = setup();
      await core.pullRequest(PULL_REQUEST);
      await core.pullRequest({ ...PULL_REQUEST, lifecycle: "merged" });

      await core.create(INIT);

      expect(card()?.prs[PULL_REQUEST.url].lifecycle).toBe("merged");
      expect((await core.pullRequest({ ...PULL_REQUEST, lifecycle: "merged" })).claimedMerge).toBe(
        false
      );
    });

    it("is dropped by the alarm when the card never comes", async () => {
      slackStub();
      const { core, fake, advance } = setup();
      await core.pullRequest(PULL_REQUEST);
      expect(fake.alarm()).toBe(T0 + CARD_TTL_MS);
      advance(CARD_TTL_MS);
      await core.alarm();
      expect(fake.values.size).toBe(0);
    });
  });

  describe("ordering and closure", () => {
    it("ignores a pull request snapshot with an older revision than the row's", async () => {
      slackStub();
      const { core, card } = setup();
      await core.create(INIT);
      await core.pullRequest({ ...PULL_REQUEST, lifecycle: "closed", revision: 20 });

      const stale = await core.pullRequest({ ...PULL_REQUEST, lifecycle: "open", revision: 10 });

      expect(stale.changed).toBe(false);
      expect(card()?.prs[PULL_REQUEST.url]).toMatchObject({ lifecycle: "closed", revision: 20 });
    });

    it("ignores a turn_accepted that arrives after its own completion", async () => {
      slackStub();
      const { core, card } = setup();
      await core.create(INIT);
      await core.event(completed());
      expect(card()).toMatchObject({ state: "done", openTurns: [] });

      await core.event(completed("msg-2"));
      await core.event({ type: "turn_accepted", messageId: "msg-2" });

      expect(card()).toMatchObject({ state: "done", openTurns: [] });
    });

    it("keeps the newer of two pending snapshots for a card that does not exist yet", async () => {
      slackStub();
      const { core, card } = setup();
      await core.pullRequest({ ...PULL_REQUEST, lifecycle: "closed", revision: 20 });
      await core.pullRequest({ ...PULL_REQUEST, lifecycle: "open", revision: 10 });

      await core.create(INIT);

      expect(card()?.prs[PULL_REQUEST.url].lifecycle).toBe("closed");
    });

    it("extends the thread mapping for an open pull request queued before the card", async () => {
      slackStub();
      const { core, env } = setup();
      await env.SLACK_KV.put(
        `thread:${INIT.channel}:${INIT.threadTs}`,
        JSON.stringify({
          sessionId: INIT.sessionId,
          repoId: "acme/app",
          repoFullName: "acme/app",
          model: "m",
          createdAt: T0,
        })
      );
      await core.pullRequest(PULL_REQUEST);

      await core.create(INIT);

      const mapping = await lookupThreadSession(env, INIT.channel, INIT.threadTs);
      expect(mapping?.extendedTtl).toBeGreaterThan(0);
    });

    it("drops a deferred edit when the thread was closed before the alarm", async () => {
      const slack = slackStub({
        "chat.update": [{ status: 429, headers: { "retry-after": "5" } }, { ok: true }],
      });
      const { core, env, advance, card } = setup();
      await core.create(INIT);
      expect(card()?.dirtyAt).toBe(T0 + 5_000);
      await closeThreadSession(env, INIT.channel, INIT.threadTs, INIT.sessionId);

      advance(5_000);
      await core.alarm();

      expect(slack.methods("chat.update")).toHaveLength(1);
      expect(card()?.dirtyAt).toBeUndefined();
    });
  });

  describe("merge announcements", () => {
    const merged = { ...PULL_REQUEST, lifecycle: "merged" as const };

    it("claims a merge once, even for two concurrent deliveries", async () => {
      slackStub();
      const { core } = setup();
      await core.create(INIT);
      await core.event(completed());

      const outcomes = await Promise.all([core.pullRequest(merged), core.pullRequest(merged)]);

      expect(outcomes.map((outcome) => outcome.claimedMerge).sort()).toEqual([false, true]);
      expect(outcomes.filter((outcome) => outcome.changed)).toHaveLength(1);
    });

    it("gives the claim back so the next event announces it", async () => {
      slackStub();
      const { core } = setup();
      await core.create(INIT);
      expect((await core.pullRequest(merged)).claimedMerge).toBe(true);
      expect((await core.pullRequest(merged)).claimedMerge).toBe(false);

      await core.releaseMergeNotice(merged.url);
      const retry = await core.pullRequest(merged);
      expect(retry).toMatchObject({ claimedMerge: true, changed: false });
    });

    it("a snapshot that changes nothing is not saved, rendered or renewed", async () => {
      const slack = slackStub();
      const { core, fake, advance, card } = setup();
      await core.create(INIT);
      await core.pullRequest(PULL_REQUEST);
      const before = card();
      slack.calls.length = 0;
      advance(60_000);

      const outcome = await core.pullRequest(PULL_REQUEST);

      expect(outcome).toMatchObject({ changed: false, claimedMerge: false });
      expect(slack.calls).toEqual([]);
      expect(card()).toEqual(before);
      expect(fake.alarm()).toBe((before?.touchedAt ?? 0) + CARD_OPEN_PR_TTL_MS);
    });
  });

  describe("lifetime", () => {
    it("drops an idle card after a week and keeps one with an open pull request for a month", async () => {
      slackStub();
      const { core, fake, advance } = setup();
      await core.create(INIT);
      expect(fake.alarm()).toBe(T0 + CARD_TTL_MS);
      await core.pullRequest(PULL_REQUEST);
      expect(fake.alarm()).toBe(T0 + CARD_OPEN_PR_TTL_MS);

      advance(CARD_TTL_MS + 1);
      await core.alarm();
      expect(fake.values.has("card")).toBe(true);
      advance(CARD_OPEN_PR_TTL_MS);
      await core.alarm();
      expect(fake.values.has("card")).toBe(false);
    });

    it("renews the lifetime when a follow-up is accepted", async () => {
      slackStub();
      const { core, fake, advance } = setup();
      await core.create(INIT);
      await core.event(completed());
      advance(CARD_TTL_MS - 1_000);
      await core.event({ type: "turn_accepted", messageId: "msg-2" });
      expect(fake.alarm()).toBe(T0 + CARD_TTL_MS - 1_000 + CARD_TTL_MS);
    });
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });
});
