import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import plugin, {
  REFRESH_PLACEHOLDER,
  brokeredCredential,
  fetchAccessToken,
  limitedUntil,
  openAIFallback,
  priceKey,
  usageCost,
  usageLimit,
} from "../src/sandbox_runtime/plugins/provider-auth.js";

const ENV = {
  CONTROL_PLANE_URL: "https://cp.example",
  SANDBOX_AUTH_TOKEN: "sandbox-token",
  SESSION_CONFIG: JSON.stringify({ sessionId: "session-1" }),
};

function broker(body, status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetchImpl };
}

test("asks the session's token broker with the sandbox token", async () => {
  const { calls, fetchImpl } = broker({
    accessToken: "access-1",
    expiresIn: 600,
    providerMetadata: { accountId: "acct-1" },
  });
  const token = await fetchAccessToken("openai", "OpenAI", ENV, fetchImpl);
  assert.deepEqual(token, { accessToken: "access-1", expiresIn: 600, accountId: "acct-1" });
  assert.equal(
    calls[0].url,
    "https://cp.example/sessions/session-1/provider-auth/openai/access-token"
  );
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sandbox-token");
});

test("rejects a failed or malformed broker response", async () => {
  await assert.rejects(
    fetchAccessToken("xai", "xAI", ENV, broker({ error: "revoked" }, 401).fetchImpl),
    /xAI token refresh failed \(401\)/
  );
  await assert.rejects(
    fetchAccessToken("xai", "xAI", ENV, broker({ accessToken: " " }).fetchImpl),
    /Invalid xAI token broker response/
  );
  await assert.rejects(
    fetchAccessToken("xai", "xAI", { ...ENV, SANDBOX_AUTH_TOKEN: "" }, broker({}).fetchImpl),
    /Missing environment/
  );
});

test("stores the brokered token with the placeholder refresh and the account", () => {
  const previous = { type: "oauth", methodID: "chatgpt-browser", metadata: { other: "kept" } };
  const credential = brokeredCredential(
    previous,
    "chatgpt-browser",
    { accessToken: "access-2", expiresIn: 60, accountId: "acct-2" },
    1_000
  );
  assert.deepEqual(credential, {
    type: "oauth",
    methodID: "chatgpt-browser",
    refresh: REFRESH_PLACEHOLDER,
    access: "access-2",
    expires: 61_000,
    metadata: { other: "kept", accountID: "acct-2" },
  });
  const xai = brokeredCredential(
    {},
    "device",
    { accessToken: "a", expiresIn: 1, accountId: null },
    0
  );
  assert.equal("metadata" in xai, false);
});

function fakeContext() {
  const registered = [];
  const hooks = [];
  const transforms = [];
  return {
    registered,
    hooks,
    transforms,
    ctx: {
      integration: {
        transform: async (callback) =>
          callback({ method: { update: (registration) => registered.push(registration) } }),
      },
      model: { transform: async (callback) => transforms.push(callback) },
      session: { hook: async (name, callback, options) => hooks.push({ name, callback, options }) },
    },
  };
}

test("replaces only the managed providers' sign-in methods", async () => {
  const previous = { ...process.env };
  try {
    process.env.XAI_OAUTH_MANAGED = "1";
    delete process.env.OPENAI_OAUTH_MANAGED;
    const { ctx, registered, hooks } = fakeContext();
    await plugin.setup(ctx);
    assert.deepEqual(
      registered.map((entry) => [entry.integrationID, entry.method.id]),
      [["xai", "device"]]
    );
    assert.equal(hooks.length, 0);
    await assert.rejects(registered[0].authorize({}), /managed by Open-Inspect/);
  } finally {
    process.env = previous;
  }
});

test("restores ChatGPT catalog prices and sends the brokered account", async () => {
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  try {
    Object.assign(process.env, ENV, { OPENAI_OAUTH_MANAGED: "1" });
    globalThis.fetch = broker({
      accessToken: "access-3",
      expiresIn: 600,
      providerMetadata: { accountId: "acct-3" },
    }).fetchImpl;
    const { ctx, registered, hooks, transforms } = fakeContext();
    await plugin.setup(ctx);

    const price = [{ input: 1, output: 2 }];
    const models = [{ id: "gpt-6.1-sol", cost: [] }];
    transforms[0]({
      provider: { get: () => ({ models: new Map([["gpt-6.1-sol", { cost: price }]]) }) },
      list: () => models,
      update: (_provider, id, update) => update(models.find((model) => model.id === id)),
    });
    assert.deepEqual(models[0].cost, price);
    assert.notEqual(priceKey("gpt-6.1-sol", "priority"), priceKey("gpt-6.1-sol"));

    const request = { headers: {} };
    hooks[0].callback(request);
    assert.deepEqual(request.headers, {});
    const refreshed = await registered[0].refresh({ type: "oauth", methodID: "chatgpt-browser" });
    assert.equal(refreshed.access, "access-3");
    assert.deepEqual(hooks[0].options, { providerID: "openai" });
    hooks[0].callback(request);
    assert.equal(request.headers["chatgpt-account-id"], "acct-3");
  } finally {
    process.env = previous;
    globalThis.fetch = originalFetch;
  }
});

const CHATGPT = "https://chatgpt.com/backend-api/codex/responses";
const OPENAI = "https://api.openai.com/v1/responses";
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

const limitReached = (resetsAt = NOW + 30 * MINUTE) =>
  Response.json(
    { error: { type: "usage_limit_reached", message: "limit", resets_at: resetsAt / 1000 } },
    { status: 429 }
  );
const foreignReasoning = () =>
  Response.json({ error: { code: "invalid_encrypted_content" } }, { status: 400 });

const ENCODE = { zstd: zstdCompressSync, gzip: gzipSync, none: (text) => text };
/** What a server makes of a request: its body, read by the encoding its headers name. */
async function received(request) {
  const decode = { zstd: zstdDecompressSync, gzip: gunzipSync }[
    request.headers.get("content-encoding")
  ];
  const bytes = new Uint8Array(await request.clone().arrayBuffer());
  return JSON.parse(new TextDecoder().decode(decode ? decode(bytes) : bytes));
}

/** One OpenCode model request: the hooks around what the ChatGPT backend answers. */
const PRICES = [
  { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } },
  { tier: { type: "context", size: 1000 }, input: 4, output: 15, cache: { read: 0.2, write: 5 } },
];

function lab({
  grant = { granted: true, apiKey: "sk-key" },
  chatgpt,
  openai,
  prices,
  settleFails,
  // What OpenCode does with every ChatGPT request unless configured otherwise.
  encoding = "zstd",
} = {}) {
  let requests = 0;
  let now = NOW;
  const control = [];
  const sent = [];
  const hooks = openAIFallback({
    env: ENV,
    now: () => now,
    prices: new Map(prices ? [[priceKey("gpt"), prices]] : []),
    fetchImpl: async (input, init) => {
      if (typeof input === "string") {
        assert.equal(
          input,
          "https://cp.example/sessions/session-1/provider-auth/openai/api-key-fallback"
        );
        assert.equal(init.headers.Authorization, "Bearer sandbox-token");
        const body = JSON.parse(init.body);
        control.push(body);
        if (!grant) return new Response("down", { status: 503 });
        if (body.type === "settle" && settleFails) return new Response("down", { status: 503 });
        if (body.type !== "request_key") return Response.json({ ok: true });
        return Response.json(grant.granted ? { ...grant, requestId: `r${++requests}` } : grant);
      }
      const body = await received(input);
      sent.push({ url: input.url, auth: input.headers.get("authorization"), input: body.input });
      return input.url === OPENAI ? (openai?.(body) ?? new Response("key")) : chatgpt(body);
    },
  });
  return {
    control,
    sent,
    advance: (ms) => (now += ms),
    async ask(input = [{ type: "message", role: "user" }]) {
      const event = {
        request: new Request(CHATGPT, {
          method: "POST",
          headers: {
            authorization: "Bearer chatgpt-token",
            "chatgpt-account-id": "acct-1",
            ...(encoding === "none" ? {} : { "content-encoding": encoding }),
          },
          body: ENCODE[encoding](JSON.stringify({ model: "gpt", input })),
        }),
        response: undefined,
      };
      await hooks.request(event);
      if (!event.response) {
        const body = await received(event.request);
        sent.push({ url: event.request.url, input: body.input });
        event.response = chatgpt(body);
      }
      await hooks.response(event);
      return event.response;
    },
  };
}

test("reads a usage limit and its reset, and nothing else, from a refusal", async () => {
  assert.deepEqual(await usageLimit(limitReached(NOW + MINUTE), NOW), { resetsAt: NOW + MINUTE });
  assert.deepEqual(await usageLimit(limitReached(NOW - MINUTE), NOW), { resetsAt: null });
  const rateLimited = Response.json({ error: { type: "rate_limit_exceeded" } }, { status: 429 });
  assert.equal(await usageLimit(rateLimited, NOW), null);
  assert.equal(await usageLimit(new Response("busy", { status: 429 }), NOW), null);
});

test("tries the login again at its reset, within an hour", () => {
  assert.equal(limitedUntil(NOW + 30 * MINUTE, NOW), NOW + 30 * MINUTE);
  assert.equal(limitedUntil(NOW + 1000, NOW), NOW + 1000);
  assert.equal(limitedUntil(NOW + 5 * 24 * 60 * MINUTE, NOW), NOW + 60 * MINUTE);
  assert.equal(limitedUntil(null, NOW), NOW + 15 * MINUTE);
});

test("carries a refused request on with the key, and goes back after the reset", async () => {
  let limited = true;
  const run = lab({ chatgpt: () => (limited ? limitReached() : new Response("login")) });

  assert.equal(await (await run.ask()).text(), "key");
  assert.deepEqual(
    run.sent.map(({ url, auth }) => [url, auth]),
    [
      [CHATGPT, undefined],
      [OPENAI, "Bearer sk-key"],
    ]
  );
  // While the limit holds, the login is not asked, but the control plane is.
  assert.equal(await (await run.ask()).text(), "key");
  assert.equal(run.sent.at(-1).url, OPENAI);
  assert.equal(run.sent.length, 3);
  const asked = { type: "request_key", resetsAt: NOW + 30 * MINUTE, estimateUsd: null, costs: [] };
  assert.deepEqual(run.control, [asked, asked]);

  limited = false;
  run.advance(31 * MINUTE);
  assert.equal(await (await run.ask()).text(), "login");
  await run.ask();
  assert.deepEqual(run.control.slice(2), [{ type: "account_restored" }]);
});

test("carries requests on however OpenCode encodes them", async () => {
  for (const encoding of Object.keys(ENCODE)) {
    const run = lab({ encoding, chatgpt: () => limitReached() });
    assert.equal(await (await run.ask([{ type: "message", id: encoding }])).text(), "key");
    assert.deepEqual(run.sent.at(-1).input, [{ type: "message", id: encoding }]);
  }
});

test("moves requests that were already on their way when another one hit the limit", async () => {
  const run = lab({ chatgpt: () => limitReached() });
  const answers = await Promise.all([run.ask(), run.ask()]);
  assert.deepEqual(await Promise.all(answers.map((answer) => answer.text())), ["key", "key"]);
});

test("stops with the control plane's reason when the key is refused", async () => {
  const run = lab({
    grant: { granted: false, message: "today's $5.00 is used up" },
    chatgpt: () => limitReached(),
  });
  const response = await run.ask();
  assert.equal(response.status, 429);
  assert.equal((await response.json()).error.message, "today's $5.00 is used up");
  assert.deepEqual(
    run.sent.map(({ url }) => url),
    [CHATGPT]
  );
});

test("leaves the login's own answer when the fallback is off or unreachable", async () => {
  for (const grant of [{ granted: false, message: null }, null]) {
    const response = await lab({ grant, chatgpt: () => limitReached() }).ask();
    assert.equal((await response.json()).error.message, "limit");
  }
});

test("does not treat the key's own rate limit as the login's", async () => {
  const run = lab({ chatgpt: () => limitReached(), openai: () => limitReached() });
  assert.equal((await run.ask()).status, 429);
  assert.equal((await run.ask()).status, 429);
  assert.deepEqual(
    run.sent.map(({ url }) => url),
    [CHATGPT, OPENAI, OPENAI]
  );
});

test("prices usage as OpenCode does", () => {
  const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
    output_tokens: 50,
  };
  assert.equal(usageCost(usage, PRICES), (300 * 2 + 600 * 0.1 + 100 * 2.5 + 50 * 10) / 1e6);
  assert.equal(usageCost({ input_tokens: 2000, output_tokens: 1 }, PRICES), (2000 * 4 + 15) / 1e6);
  assert.equal(usageCost(usage, undefined), null);
});

test("tells what each request cost before asking for the next", async () => {
  const usage = { input_tokens: 500, output_tokens: 100 };
  const events = [
    { type: "response.created", response: { usage: null } },
    { type: "response.completed", response: { usage } },
  ];
  const stream = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const run = lab({
    prices: PRICES,
    chatgpt: () => limitReached(),
    openai: () => new Response(stream),
  });
  // Read as OpenCode does: up to the last event, not to the end of the stream.
  const reader = (await run.ask()).body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), stream);
  await reader.cancel();
  await run.ask();
  const cost = (500 * 2 + 100 * 10) / 1e6;
  assert.equal(run.control[0].type, "request_key");
  assert.ok(run.control[0].estimateUsd > 0.02);
  assert.deepEqual(run.control.slice(1), [
    { type: "settle", requestId: "r1", costUsd: cost },
    { type: "request_key", resetsAt: NOW + 30 * MINUTE, estimateUsd: cost, costs: [] },
  ]);
});

test("a request OpenAI refuses costs nothing, and an unfinished one keeps its estimate", async () => {
  let answer = () => new Response("bad", { status: 500 });
  const run = lab({ prices: PRICES, chatgpt: () => limitReached(), openai: () => answer() });
  await run.ask();
  answer = () => new Response("data: {}\n\n");
  await (await run.ask()).body.cancel();
  await run.ask();
  assert.deepEqual(
    run.control.filter(({ type }) => type === "settle"),
    [{ type: "settle", requestId: "r1", costUsd: 0 }]
  );
});

test("a cost that couldn't be reported goes with the next request", async () => {
  const run = lab({
    chatgpt: () => limitReached(),
    openai: () => new Response("bad", { status: 500 }),
    settleFails: true,
  });
  for (let i = 0; i < 3; i++) await run.ask();
  const costs = run.control.filter(({ type }) => type === "request_key").map((body) => body.costs);
  assert.deepEqual(costs, [
    [],
    [{ requestId: "r1", costUsd: 0 }],
    [{ requestId: "r2", costUsd: 0 }],
  ]);
});

test("reports a failed connection to OpenAI as retryable", async () => {
  const run = lab({
    chatgpt: () => limitReached(),
    openai: () => {
      throw new Error("connection reset");
    },
  });
  assert.equal((await run.ask()).status, 503);
});

test("drops reasoning the other organization encrypted, both ways", async () => {
  const has = (body, owner) =>
    body.input.some((item) => item.encrypted_content?.startsWith(`${owner}:`));
  let limited = true;
  const run = lab({
    chatgpt: (body) =>
      limited ? limitReached() : has(body, "key") ? foreignReasoning() : new Response("login"),
    openai: (body) => (has(body, "login") ? foreignReasoning() : new Response("key")),
  });
  const history = [
    { type: "message", role: "user" },
    { type: "reasoning", id: "rs_1", encrypted_content: "login:1" },
    { type: "function_call", id: "fc_1", call_id: "call_1" },
    { type: "function_call_output", call_id: "call_1" },
  ];
  assert.equal(await (await run.ask(history)).text(), "key");
  assert.deepEqual(run.sent.at(-1).input, [
    { type: "message", role: "user" },
    { type: "function_call", call_id: "call_1" },
    { type: "function_call_output", call_id: "call_1" },
  ]);

  // Known foreign reasoning is left out at once from then on; the key's own is kept.
  history.push({ type: "reasoning", id: "rs_2", encrypted_content: "key:2" });
  const before = run.sent.length;
  assert.equal(await (await run.ask(history)).text(), "key");
  assert.equal(run.sent.length, before + 1);
  assert.equal(run.sent.at(-1).input.at(-1).encrypted_content, "key:2");

  limited = false;
  run.advance(31 * MINUTE);
  assert.equal(await (await run.ask(history)).text(), "login");
  assert.equal(
    run.sent.at(-1).input.some((item) => item.type === "reasoning"),
    false
  );
});

test("passes on the refusal when the history rests on a foreign encrypted summary", async () => {
  const run = lab({ chatgpt: () => limitReached(), openai: () => foreignReasoning() });
  const response = await run.ask([{ type: "compaction", encrypted_content: "login:summary" }]);
  assert.equal(response.status, 400);
});

test("leaves other requests alone", async () => {
  const hooks = openAIFallback({ env: ENV, fetchImpl: () => assert.fail("no request expected") });
  const event = {
    request: new Request("https://chatgpt.com/backend-api/codex/models"),
    response: limitReached(),
  };
  await hooks.request(event);
  await hooks.response(event);
  assert.equal(event.response.status, 429);
});

test("registers the fallback only when the workspace has it on", async () => {
  const previous = { ...process.env };
  try {
    Object.assign(process.env, ENV, { OPENAI_OAUTH_MANAGED: "1", OPENAI_API_KEY_FALLBACK: "1" });
    const { ctx, hooks } = fakeContext();
    const provider = { settings: { transport: "websocket", baseURL: "kept" } };
    ctx.provider = {
      transform: async (callback) =>
        callback({ get: () => provider, update: (_id, update) => update(provider) }),
    };
    await plugin.setup(ctx);
    assert.deepEqual(
      hooks.map(({ name }) => name),
      ["model.request", "http.request", "http.response"]
    );
    assert.deepEqual(provider.settings, { transport: "http", baseURL: "kept" });
  } finally {
    process.env = previous;
  }
});
