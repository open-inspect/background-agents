import { beforeEach, describe, expect, it } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import { createProviderApiKey } from "../../src/db/provider-api-keys";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { SessionInternalPaths } from "../../src/session/contracts";
import { cleanD1Tables } from "./cleanup";
import {
  initNamedSession,
  queryDO,
  routeRequest,
  seedSandboxAuth,
  serviceFetch,
  sqlDatabase,
} from "./helpers";

const ACCOUNT_ID = "b".repeat(32);
const SETTINGS = "https://test.local/model-provider-account-defaults/openai/api-key-fallback";
const RESETS_AT = Date.UTC(2030, 0, 2, 10, 48);

let counter = 0;

async function seedOpenAI({ key = true }: { key?: boolean } = {}) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
      (id, provider, display_name, external_account_id, status, created_at, updated_at)
      VALUES (?, 'openai', 'Team ChatGPT', 'acct-1', 'active', ?, ?)`
  )
    .bind(ACCOUNT_ID, now, now)
    .run();
  await new ProviderDefaultStore(sqlDatabase(env.DB)).set("openai", ACCOUNT_ID, null, now);
  if (key) {
    await createProviderApiKey(
      sqlDatabase(env.DB),
      env,
      "openai",
      { OPENAI_API_KEY: "sk-fallback-secret" },
      { userId: null }
    );
  }
}

async function openAISession(authMode: "provider_account" | "api_key" = "provider_account") {
  const name = `api-key-fallback-${Date.now()}-${counter++}`;
  const { stub } = await initNamedSession(name, {
    providerAuth:
      authMode === "provider_account"
        ? [
            {
              provider: "openai",
              authMode,
              providerAccountId: ACCOUNT_ID,
              selectionSource: "explicit",
            },
          ]
        : [],
  });
  await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
  const ask = (body: unknown, provider = "openai", routeEnv = env) =>
    routeRequest(
      new Request(`http://localhost/sessions/${name}/provider-auth/${provider}/api-key-fallback`, {
        method: "POST",
        headers: { Authorization: "Bearer sandbox-token", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      routeEnv,
      createExecutionContext()
    );
  const request = async (estimateUsd: number | null = 1) =>
    (await ask({ type: "request_key", resetsAt: RESETS_AT, estimateUsd })).json<{
      granted: boolean;
      apiKey?: string;
      requestId: string;
      message?: string | null;
    }>();
  const settle = (requestId: string, costUsd: number) =>
    ask({ type: "settle", requestId, costUsd });
  const notes = async () =>
    (
      await queryDO<{ data: string }>(
        stub,
        "SELECT data FROM events WHERE type = 'warning' ORDER BY created_at, rowid"
      )
    ).map((row) => (JSON.parse(row.data) as { message: string }).message);
  return { name, stub, ask, request, settle, notes };
}

const readSettings = async () =>
  (await serviceFetch(SETTINGS)).json<{ dailyLimitUsd: number | null; spentTodayUsd: number }>();

const setLimit = (dailyLimitUsd: number | null) =>
  serviceFetch(SETTINGS, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dailyLimitUsd }),
  });

describe("API key fallback", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await env.DB.exec(
      "DELETE FROM model_provider_api_key_fallbacks; DELETE FROM model_provider_api_key_fallback_requests; DELETE FROM model_provider_account_defaults WHERE provider = 'openai'; DELETE FROM model_provider_account_credentials WHERE provider_account_id IN (SELECT id FROM model_provider_accounts WHERE provider = 'openai'); DELETE FROM model_provider_accounts WHERE provider = 'openai';"
    );
  });

  it("is off until a daily limit is set, and then hands out nothing", async () => {
    await seedOpenAI();
    const session = await openAISession();

    expect(await readSettings()).toEqual({ dailyLimitUsd: null, spentTodayUsd: 0 });
    expect(await session.request()).toEqual({ granted: false, message: null });
    expect(await session.notes()).toEqual([]);
    expect((await readSettings()).spentTodayUsd).toBe(0);
  });

  it("needs a stored API key and a positive limit to be turned on", async () => {
    await seedOpenAI({ key: false });
    expect((await setLimit(10)).status).toBe(409);
    expect((await setLimit(0)).status).toBe(400);
    expect((await setLimit(null)).status).toBe(200);
  });

  it("grants the key, says so once, and returns to the account", async () => {
    await seedOpenAI();
    expect((await setLimit(5)).status).toBe(200);
    const session = await openAISession();

    const granted = await session.ask({ type: "request_key", resetsAt: RESETS_AT });
    expect(granted.headers.get("Cache-Control")).toContain("no-store");
    expect(await granted.json()).toEqual({
      granted: true,
      apiKey: "sk-fallback-secret",
      requestId: expect.any(String),
    });
    await session.request();
    const switched =
      "ChatGPT usage limit reached. This run continues on the OpenAI API key, billed at API prices, until the limit resets (2030-01-02 10:48 UTC).";
    expect(await session.notes()).toEqual([switched]);

    // A replaced sandbox starts over: its own switch is news again.
    await queryDO(session.stub, "UPDATE sandbox SET modal_sandbox_id = 'sandbox-2'");
    await session.request();
    expect(await session.notes()).toEqual([switched, switched]);

    for (let i = 0; i < 2; i++) await session.ask({ type: "account_restored" });
    expect(await session.notes()).toEqual([
      switched,
      switched,
      "This run is back on the ChatGPT account.",
    ]);
  });

  it("counts a request at its estimate until its cost is reported, once", async () => {
    await seedOpenAI();
    await setLimit(5);
    const session = await openAISession();
    const { requestId } = await session.request(2);
    expect((await readSettings()).spentTodayUsd).toBe(2);

    await session.settle(requestId, 0.5);
    await session.settle(requestId, 0);
    expect((await readSettings()).spentTodayUsd).toBe(0.5);

    // Another session's report can't touch it, and an unpriced request isn't free.
    const other = await openAISession();
    const second = await session.request(null);
    await other.settle(second.requestId, 0);
    expect((await readSettings()).spentTodayUsd).toBe(1.5);
  });

  it("refuses once today's limit is used up, also after the session is deleted", async () => {
    await seedOpenAI();
    await setLimit(5);
    const first = await openAISession();
    const { requestId } = await first.request(1);
    await first.settle(requestId, 5);
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(first.name).run();

    const session = await openAISession();
    const refused = await session.request();
    expect(refused.granted).toBe(false);
    expect(refused.message).toContain("today's $5.00");
    expect(await session.notes()).toEqual([]);

    await setLimit(6);
    expect(await session.request()).toMatchObject({ granted: true });

    // Yesterday's use doesn't count today.
    await env.DB.prepare(
      "UPDATE model_provider_api_key_fallback_requests SET day_index = day_index - 1"
    ).run();
    expect((await readSettings()).spentTodayUsd).toBe(0);
  });

  it("books costs that come with a request before judging it", async () => {
    await seedOpenAI();
    await setLimit(5);
    const session = await openAISession();
    const { requestId } = await session.request(1);
    const answer = await session.ask({
      type: "request_key",
      estimateUsd: 1,
      costs: [{ requestId, costUsd: 5 }],
    });
    expect(await answer.json()).toMatchObject({ granted: false });
    expect((await readSettings()).spentTodayUsd).toBe(5);
  });

  it("does not let requests that arrive together pass on the same total", async () => {
    await seedOpenAI();
    await setLimit(3);
    const session = await openAISession();
    const answers = await Promise.all(Array.from({ length: 8 }, () => session.request(1)));
    expect(answers.filter((answer) => answer.granted)).toHaveLength(3);
  });

  it("refuses sessions that do not run on a connected account", async () => {
    await seedOpenAI();
    await setLimit(5);
    const session = await openAISession("api_key");
    const response = await session.ask({ type: "request_key" });
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("sk-fallback-secret");
  });

  it.each([
    ["disabled", "status = 'disabled'"],
    ["waiting for a reconnect", "status = 'reconnect_required'"],
    ["archived", "archived_at = 1"],
  ])("refuses a session whose account is %s", async (_state, change) => {
    await seedOpenAI();
    await setLimit(5);
    const session = await openAISession();
    const { requestId } = await session.request(1);
    await env.DB.prepare(
      "DELETE FROM model_provider_account_defaults WHERE provider = 'openai'"
    ).run();
    await env.DB.prepare(`UPDATE model_provider_accounts SET ${change} WHERE id = ?`)
      .bind(ACCOUNT_ID)
      .run();

    const answer = await session.ask({
      type: "request_key",
      estimateUsd: 1,
      costs: [{ requestId, costUsd: 0.5 }],
    });
    expect(await answer.json()).toEqual({ granted: false, message: null });
    expect((await readSettings()).spentTodayUsd).toBe(0.5);
  });

  it("releases the reservation when the switch cannot be delivered", async () => {
    await seedOpenAI();
    await setLimit(1);
    const session = await openAISession();
    const failing = (stub: DurableObjectStub) =>
      new Proxy(stub, {
        get(target, property) {
          if (property !== "fetch") return Reflect.get(target, property);
          return async (request: Request) => {
            if (new URL(request.url).pathname === SessionInternalPaths.apiKeyFallback) {
              throw new Error("runtime unreachable");
            }
            return target.fetch(request);
          };
        },
      });
    const SESSION = new Proxy(env.SESSION, {
      get(target, property) {
        if (property === "get") return (id: DurableObjectId) => failing(target.get(id));
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const answer = await session.ask({ type: "request_key", estimateUsd: 1 }, "openai", {
      ...env,
      SESSION,
    });
    expect(answer.status).toBe(503);
    expect((await readSettings()).spentTodayUsd).toBe(0);
    expect(await session.request(1)).toMatchObject({ granted: true });
  });

  it("refuses other providers and people without permission", async () => {
    await seedOpenAI();
    const session = await openAISession();
    expect((await session.ask({ type: "request_key" }, "xai")).status).toBe(400);
    const viewer = await serviceFetch(SETTINGS, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dailyLimitUsd: 5 }),
      as: { userId: "66666666666666666666666666666666", role: "viewer" },
    });
    expect(viewer.status).toBe(403);
  });
});
