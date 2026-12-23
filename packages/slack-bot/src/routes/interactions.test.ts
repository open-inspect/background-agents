import { describe, expect, it } from "vitest";
import { makeExecutionContext, createMockKV } from "../test-helpers";
import type { Env } from "../types";
import { interactionRoutes } from "./interactions";

async function sign(secret: string, timestamp: string, body: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`)
  );
  return `v0=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function post(secret: string, env: Env) {
  const body = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", actions: [] }))}`;
  const timestamp = `${Math.floor(Date.now() / 1000)}`;
  return interactionRoutes.request(
    "/interactions",
    {
      method: "POST",
      headers: {
        "x-slack-signature": await sign(secret, timestamp, body),
        "x-slack-request-timestamp": timestamp,
      },
      body,
    },
    env,
    makeExecutionContext()
  );
}

describe("POST /interactions signing secrets", () => {
  const env = {
    SLACK_KV: createMockKV(),
    SLACK_SIGNING_SECRET: "bot-secret",
    OPS_SLACK_SIGNING_SECRET: "ops-secret",
    OPS_SLACK_BOT_TOKEN: "xoxb-ops",
  } as unknown as Env;

  it("accepts the bot's secret and the ops app's, and refuses another", async () => {
    expect((await post("bot-secret", env)).status).toBe(200);
    expect((await post("ops-secret", env)).status).toBe(200);
    expect((await post("other", env)).status).toBe(401);
  });

  it("ignores the ops secret when the ops token is not set", async () => {
    const bare = { ...env, OPS_SLACK_BOT_TOKEN: undefined } as unknown as Env;
    expect((await post("ops-secret", bare)).status).toBe(401);
  });
});
