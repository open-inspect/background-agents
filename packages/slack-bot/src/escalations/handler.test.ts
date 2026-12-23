import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockKV } from "../test-helpers";
import type { Env, SlackInteractionPayload } from "../types";
import { recommendationHash } from "./core";
import { handleEscalationInteraction } from "./handler";

const REC = "Approved: cap the export at 10k rows and fail clearly above it.";
const ESCALATION = `Should the export be capped?\n\nRecommendation: ${REC}\n\nEscalation kind: product`;
const TODAY = () => new Date().toISOString().slice(0, 10);

interface Comment {
  id: string;
  body: string;
  createdAt: string;
  user: { id: string; app: boolean } | null;
}

interface World {
  readAuths: string[];
  slackEmail: string | null;
  linearUsers: Record<string, { id: string; name: string }>;
  labels: string[];
  comments: Comment[];
  calls: { target: string; body: Record<string, unknown> }[];
  failUpdate: boolean;
  failChatUpdate: boolean;
  failOpenView: boolean;
  /** After this many issue reads, the label is gone (someone settled it meanwhile). */
  settleAfterReads: number | null;
  tokenRequests: number;
  issueReads: number;
}

let world: World;

function freshWorld(): World {
  return {
    readAuths: [],
    slackEmail: "pat@example.com",
    linearUsers: { "pat@example.com": { id: "u-pat", name: "Pat Lee" } },
    labels: ["agent-escalated"],
    comments: [
      {
        id: "c1",
        body: ESCALATION,
        createdAt: "2026-12-09T10:00:00Z",
        user: { id: "bot", app: true },
      },
      {
        id: "c2",
        body: "Sized by the triage-ticket automation at 2026-12-09T09:00:00Z",
        createdAt: "2026-12-09T09:00:00Z",
        user: { id: "bot", app: true },
      },
    ],
    calls: [],
    failUpdate: false,
    failChatUpdate: false,
    failOpenView: false,
    settleAfterReads: null,
    tokenRequests: 0,
    issueReads: 0,
  };
}

function issue() {
  return {
    id: "issue-uuid",
    identifier: "COD-1",
    url: "https://linear.app/x/issue/COD-1",
    description: null,
    createdAt: "2026-12-09T08:00:00Z",
    labels: { nodes: world.labels.map((name) => ({ id: `lbl-${name}`, name })) },
    assignee: { id: "u-kate" },
    team: {
      states: {
        nodes: [
          { id: "s-todo", name: "Todo", type: "unstarted" },
          { id: "s-canceled", name: "Canceled", type: "canceled" },
        ],
      },
    },
    comments: { nodes: world.comments },
  };
}

function fakeFetch(input: string | URL | Request, init?: RequestInit) {
  const url = String(input);
  const body =
    init?.body && !url.endsWith("/oauth/token")
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : {};
  const json = (value: unknown) =>
    Promise.resolve(new Response(JSON.stringify(value), { status: 200 }));
  if (url.includes("slack.com/api/")) {
    const method = url.split("/api/")[1].split("?")[0];
    world.calls.push({ target: method, body });
    if (method === "users.info") {
      return json({
        ok: true,
        user: {
          id: "U1",
          name: "pat",
          profile: world.slackEmail ? { email: world.slackEmail } : {},
        },
      });
    }
    if (method === "views.open" && world.failOpenView) {
      return json({ ok: false, error: "expired_trigger_id" });
    }
    if (method === "chat.update" && world.failChatUpdate) {
      return json({ ok: false, error: "message_not_found" });
    }
    if (method === "chat.postEphemeral") return json({ ok: true, message_ts: "1" });
    return json({ ok: true });
  }
  if (url.endsWith("/oauth/token")) {
    world.tokenRequests += 1;
    return json({ access_token: "minted-token", token_type: "Bearer", expires_in: 2592000 });
  }
  const query = String(body.query);
  const vars = body.variables as Record<string, string & Record<string, unknown>>;
  const auth = (init?.headers as Record<string, string>).Authorization;
  if (query.includes("email: { eq: $email }") || query.includes("issue(id"))
    world.readAuths.push(auth);
  if (query.includes("email: { eq: $email }")) {
    const user = world.linearUsers[vars.email];
    return json({ data: { users: { nodes: user ? [user] : [] } } });
  }
  if (query.includes("issue(id")) {
    world.issueReads += 1;
    if (world.settleAfterReads !== null && world.issueReads > world.settleAfterReads)
      world.labels = [];
    return json({ data: { issue: issue() } });
  }
  if (query.includes("app: { eq: true }")) {
    return json({ data: { users: { nodes: [{ id: `agent:${vars.name}` }] } } });
  }
  const isComment = query.includes("commentCreate");
  if (!isComment && world.failUpdate) {
    return Promise.resolve(
      new Response(JSON.stringify({ errors: [{ message: "boom" }] }), { status: 500 })
    );
  }
  world.calls.push({
    target: isComment ? "linear:comment" : "linear:update",
    body: { auth, ...vars },
  });
  if (isComment) {
    world.comments.push({
      id: "new",
      body: String(vars.body),
      createdAt: "2026-12-09T11:00:00Z",
      user: { id: "slack-app", app: true },
    });
  } else {
    world.labels = [];
  }
  return json({ data: { commentCreate: { success: true }, issueUpdate: { success: true } } });
}

/** A Durable Object namespace whose objects hold one lock each, like EscalationLockDO. */
function fakeLockNamespace() {
  const held = new Set<string>();
  return {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async (url: string) => {
        if (url.endsWith("/release")) {
          held.delete(name);
          return new Response("released");
        }
        if (held.has(name)) return new Response("held", { status: 409 });
        held.add(name);
        return new Response("acquired");
      },
    }),
    held,
  } as unknown as DurableObjectNamespace & { held: Set<string> };
}

let env: Env;
const writes = () => world.calls.filter((c) => c.target.startsWith("linear:"));
const ephemeral = () =>
  world.calls.filter((c) => c.target === "chat.postEphemeral").map((c) => String(c.body.text));

async function click(
  action: string,
  recommendation: string = REC,
  extra: Partial<SlackInteractionPayload> = {},
  commentId = "c1"
) {
  const pending: Promise<void>[] = [];
  const value = JSON.stringify({
    i: "COD-1",
    h: await recommendationHash(recommendation),
    c: commentId,
  });
  const response = await handleEscalationInteraction(
    {
      type: "block_actions",
      trigger_id: "trig",
      user: { id: "U1" },
      channel: { id: "C1" },
      message: { ts: "1.1", blocks: [{ type: "section" }, { type: "actions" }] },
      actions: [{ action_id: action, value }],
      ...extra,
    },
    env,
    "xoxb-bot",
    (p) => void pending.push(p)
  );
  await Promise.all(pending);
  return response;
}

async function submit(text: string) {
  const pending: Promise<void>[] = [];
  const response = await handleEscalationInteraction(
    {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: "esc_answer",
        private_metadata: JSON.stringify({
          value: { i: "COD-1", h: await recommendationHash(REC), c: "c1" },
          channel: "C1",
          ts: "1.1",
        }),
        state: { values: { esc_answer_block: { esc_answer_input: { value: text } } } },
      },
    },
    env,
    "xoxb-bot",
    (p) => void pending.push(p)
  );
  await Promise.all(pending);
  return response;
}

beforeEach(() => {
  world = freshWorld();
  env = {
    SLACK_KV: createMockKV(),
    ESCALATION_LOCK: fakeLockNamespace(),
    FLEET_LINEAR_API_KEY: "lin_api_read",
    FLEET_LINEAR_CLIENT_ID: "client-id",
    FLEET_LINEAR_CLIENT_SECRET: "client-secret",
  } as unknown as Env;
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => vi.unstubAllGlobals());

describe("escalation buttons", () => {
  it("is inert without the Linear credentials", async () => {
    env = { ...env, FLEET_LINEAR_CLIENT_SECRET: undefined } as Env;
    expect(await click("esc:approve")).toBeNull();
    expect(world.calls).toEqual([]);
  });

  it("reads with the optional read-only key when it is set", async () => {
    await click("esc:approve");
    expect(world.readAuths.length).toBeGreaterThan(0);
    expect(new Set(world.readAuths)).toEqual(new Set(["lin_api_read"]));
  });

  it("reads with the app's own token when no read-only key is set", async () => {
    env = { ...env, FLEET_LINEAR_API_KEY: undefined } as Env;
    await click("esc:approve");
    expect(world.readAuths.length).toBeGreaterThan(0);
    expect(new Set(world.readAuths)).toEqual(new Set(["Bearer minted-token"]));
    expect(writes()).toHaveLength(2);
  });

  it("ignores other action ids", async () => {
    expect(await click("select_repo")).toBeNull();
  });

  it("refuses a clicker whose Slack email is not an active Linear user", async () => {
    world.linearUsers = {};
    await click("esc:approve");
    expect(writes()).toEqual([]);
    expect(ephemeral()[0]).toContain("active Linear account");
  });

  it("refuses a clicker with no readable Slack email", async () => {
    world.slackEmail = null;
    await click("esc:approve");
    expect(writes()).toEqual([]);
    expect(ephemeral()).toHaveLength(1);
  });

  it("approves a sized ticket to the implementer, naming the person and Slack", async () => {
    await click("esc:approve");
    const [comment, update] = writes();
    expect(comment.body).toMatchObject({
      issueId: "issue-uuid",
      auth: "Bearer minted-token",
      body: `Decision (Pat Lee, ${TODAY()}, via Slack): ${REC}`,
    });
    expect(update.body.input).toEqual({
      assigneeId: "u-kate",
      removedLabelIds: ["lbl-agent-escalated"],
      delegateId: "agent:agent-implementer",
    });
    const settle = world.calls.find((c) => c.target === "chat.update")!;
    expect(settle.body).toMatchObject({
      channel: "C1",
      ts: "1.1",
      text: expect.stringContaining("Approved by <@U1>"),
    });
    expect(JSON.stringify(settle.body.blocks)).not.toContain('"actions"');
  });

  it("sends an unsized ticket back through triage", async () => {
    world.comments.pop();
    await click("esc:approve");
    expect(writes()[1].body.input).toMatchObject({ delegateId: "agent:agent-triage" });
  });

  it("closes as Canceled with no delegate", async () => {
    await click("esc:close");
    const [comment, update] = writes();
    expect(String(comment.body.body)).toContain("via Slack): close, not to be built.");
    expect(update.body.input).toEqual({
      assigneeId: "u-kate",
      removedLabelIds: ["lbl-agent-escalated"],
      stateId: "s-canceled",
      delegateId: null,
    });
  });

  it("opens a modal for Answer differently and writes nothing yet", async () => {
    await click("esc:answer");
    expect(writes()).toEqual([]);
    const open = world.calls.find((c) => c.target === "views.open")!;
    expect(open.body).toMatchObject({ trigger_id: "trig", view: { callback_id: "esc_answer" } });
  });

  it("rejects a short answer in the modal", async () => {
    expect(await submit("yes")).toMatchObject({ response_action: "errors" });
    expect(writes()).toEqual([]);
  });

  it("records a long answer and requeues to triage", async () => {
    await click("esc:answer");
    expect(await submit("Cap it at 50k rows, not 10k, and log the overflow.")).toEqual({});
    const [comment, update] = writes();
    expect(String(comment.body.body)).toContain("via Slack): Cap it at 50k rows");
    expect(update.body.input).toMatchObject({ delegateId: "agent:agent-triage" });
    expect(world.calls.some((c) => c.target === "chat.update")).toBe(true);
  });

  it("is idempotent: a second click after the first writes nothing", async () => {
    await click("esc:approve");
    const first = writes().length;
    await click("esc:approve");
    expect(writes()).toHaveLength(first);
    expect(ephemeral().at(-1)).toContain("no longer escalated");
  });

  it("stops when the recommendation changed since the message", async () => {
    await click("esc:approve", "An older recommendation, long enough to count.");
    expect(writes()).toEqual([]);
    expect(ephemeral()[0]).toContain("escalation changed");
  });

  it("ignores an app comment but stops for a person's newer comment", async () => {
    world.comments.push({
      id: "c3",
      body: "fleet note",
      createdAt: "2026-12-09T10:30:00Z",
      user: { id: "bot", app: true },
    });
    await click("esc:approve");
    expect(writes()).toHaveLength(2);

    world = freshWorld();
    world.comments.push({
      id: "c4",
      body: "Decision (Kate, 2026-12-09): no",
      createdAt: "2026-12-09T10:30:00Z",
      user: { id: "u-kate", app: false },
    });
    await click("esc:approve");
    expect(writes()).toEqual([]);
    expect(ephemeral()[0]).toContain("already answered");
  });

  it("finishes a half-written decision without a second comment", async () => {
    world.comments.push({
      id: "landed",
      body: `Decision (Pat Lee, ${TODAY()}, via Slack): ${REC}`,
      createdAt: "2026-12-09T11:00:00Z",
      user: { id: "slack-app", app: true },
    });
    await click("esc:approve");
    expect(writes().map((w) => w.target)).toEqual(["linear:update"]);
  });

  it("refuses a click for an escalation that is no longer the newest", async () => {
    world.comments.push({
      id: "c9",
      body: `Another question?\n\nRecommendation: ${REC}\n\nEscalation kind: product`,
      createdAt: "2026-12-09T10:45:00Z",
      user: { id: "bot", app: true },
    });
    await click("esc:approve");
    expect(writes()).toEqual([]);
    expect(ephemeral()[0]).toContain("escalation changed");
  });

  it("holds an atomic per-issue lock: a concurrent click writes nothing", async () => {
    (env.ESCALATION_LOCK as unknown as { held: Set<string> }).held.add("issue-uuid");
    await click("esc:approve");
    expect(writes()).toEqual([]);
    expect(ephemeral()[0]).toContain("Already being handled");
    // and a finished decision frees it
    (env.ESCALATION_LOCK as unknown as { held: Set<string> }).held.clear();
    await click("esc:approve");
    expect((env.ESCALATION_LOCK as unknown as { held: Set<string> }).held.size).toBe(0);
  });

  it("tells the clicker when the message update fails", async () => {
    world.failChatUpdate = true;
    await click("esc:approve");
    expect(writes()).toHaveLength(2);
    expect(ephemeral().at(-1)).toContain("could not be updated");
  });

  it("takes the buttons off a stale message on a later click", async () => {
    await click("esc:approve");
    world.calls = [];
    await click("esc:close");
    expect(writes()).toEqual([]);
    const settle = world.calls.find((c) => c.target === "chat.update")!;
    expect(JSON.stringify(settle.body.blocks)).not.toContain('"actions"');
  });

  it("tells the clicker a decision was recorded when only the requeue failed, then retries it", async () => {
    world.failUpdate = true;
    await click("esc:approve");
    expect(writes().map((w) => w.target)).toEqual(["linear:comment"]);
    expect(ephemeral().at(-1)).toContain("Decision recorded; requeue failed");

    world.failUpdate = false;
    world.calls = [];
    await click("esc:approve");
    expect(writes().map((w) => w.target)).toEqual(["linear:update"]);
  });

  it("mints the Linear write token from client credentials once and reuses it", async () => {
    await click("esc:approve");
    world = { ...freshWorld(), tokenRequests: world.tokenRequests };
    await click("esc:approve");
    expect(world.tokenRequests).toBe(1);
  });

  it("rechecks under the lock: an escalation settled meanwhile is not written", async () => {
    world.settleAfterReads = 1; // the first read passes, the one under the lock does not
    await click("esc:approve");
    expect(writes()).toEqual([]);
    expect(ephemeral()[0]).toContain("no longer escalated");
    expect((env.ESCALATION_LOCK as unknown as { held: Set<string> }).held.size).toBe(0);
  });

  it("resumes another person's recorded decision instead of writing a new one", async () => {
    world.comments.push({
      id: "landed",
      body: "Decision (Kate Lee, 2026-12-08, via Slack): close, not to be built. Not wanted.",
      createdAt: "2026-12-09T11:00:00Z",
      user: { id: "slack-app", app: true },
    });
    await click("esc:approve");
    expect(writes().map((w) => w.target)).toEqual(["linear:update"]);
    expect(writes()[0].body.input).toMatchObject({ stateId: "s-canceled", delegateId: null });
    expect(ephemeral()[0]).toContain("already recorded by Kate Lee");
    const settle = world.calls.find((c) => c.target === "chat.update")!;
    expect(settle.body.text).toContain("Closed by Kate Lee");
  });

  it("opens the modal before any Linear read, and says so when Slack refuses it", async () => {
    world.failOpenView = true;
    await click("esc:answer");
    expect(world.issueReads).toBe(0);
    expect(ephemeral().at(-1)).toContain("That took too long, click again");
  });
});
