/**
 * Control-plane-managed subscription sign-in for OpenCode 2.
 *
 * ChatGPT and SuperGrok subscriptions rotate their refresh tokens, so the
 * control plane keeps them and the sandbox only ever holds short-lived access
 * tokens. Once the server is up, the supervisor stores an expired placeholder
 * credential for each managed provider through OpenCode's credential API. This
 * plugin replaces the refresh of that credential's sign-in method: whenever
 * the credential is within OpenCode's expiry window, OpenCode asks the control
 * plane's token broker instead of the provider.
 *
 * With the workspace's API key fallback on (OPENAI_API_KEY_FALLBACK), a request
 * the ChatGPT login refuses at its usage limit is sent again with the OpenAI API
 * key, so the turn carries on. See `openAIFallback`.
 *
 * Plain module, no imports: OpenCode loads `export default { id, setup }`.
 */

export const REFRESH_PLACEHOLDER = "managed-by-control-plane";
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_EXPIRES_IN_SECONDS = 3600;

// The sign-in methods the supervisor stores the placeholders under (see
// MANAGED_OAUTH_PROVIDERS in opencode_server.py): Codex-style ChatGPT tokens
// for OpenAI, the device grant for xAI.
export const MANAGED_PROVIDERS = [
  {
    marker: "OPENAI_OAUTH_MANAGED",
    provider: "openai",
    label: "OpenAI",
    method: { id: "chatgpt-browser", type: "oauth", label: "ChatGPT subscription" },
  },
  {
    marker: "XAI_OAUTH_MANAGED",
    provider: "xai",
    label: "xAI",
    method: { id: "device", type: "oauth", label: "SuperGrok subscription" },
  },
];

function sessionId(env) {
  try {
    const config = JSON.parse(env.SESSION_CONFIG || "{}");
    return config.sessionId || config.session_id || "";
  } catch {
    return "";
  }
}

export async function fetchAccessToken(provider, label, env = process.env, fetchImpl = fetch) {
  const controlPlaneUrl = env.CONTROL_PLANE_URL;
  const authToken = env.SANDBOX_AUTH_TOKEN;
  const session = sessionId(env);
  if (!controlPlaneUrl || !authToken || !session) {
    throw new Error(`Missing environment for ${label} token refresh`);
  }
  const response = await fetchImpl(
    `${controlPlaneUrl}/sessions/${encodeURIComponent(session)}/provider-auth/${provider}/access-token`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    const body = (await response.text()).slice(0, 200);
    throw new Error(`${label} token refresh failed (${response.status}): ${body}`);
  }
  const result = await response.json();
  const expiresIn = result?.expiresIn ?? DEFAULT_EXPIRES_IN_SECONDS;
  if (
    typeof result?.accessToken !== "string" ||
    !result.accessToken.trim() ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new Error(`Invalid ${label} token broker response`);
  }
  return {
    accessToken: result.accessToken,
    expiresIn,
    accountId: result.providerMetadata?.accountId || null,
  };
}

/** The credential OpenCode stores after a brokered refresh. */
export function brokeredCredential(previous, methodID, token, now = Date.now()) {
  const metadata = token.accountId
    ? { ...previous?.metadata, accountID: token.accountId }
    : previous?.metadata;
  return {
    type: "oauth",
    methodID,
    refresh: REFRESH_PLACEHOLDER,
    access: token.accessToken,
    expires: now + token.expiresIn * 1000,
    ...(metadata ? { metadata } : {}),
  };
}

export function managedProviders(env = process.env) {
  return MANAGED_PROVIDERS.filter((entry) => env[entry.marker]);
}

const FALLBACK_MARKER = "OPENAI_API_KEY_FALLBACK";
const OPENAI_API_ORIGIN = "https://api.openai.com";
const OPENAI_RESPONSES_URL = `${OPENAI_API_ORIGIN}/v1/responses`;
const MINUTE_MS = 60_000;
// How long to stay on the key before trying the login again. A login can come
// back before its announced reset (bought credits, an early reset), and trying
// costs one refused request, so a long limit is checked every hour.
const LIMIT_MAX_MS = 60 * MINUTE_MS;
const LIMIT_UNKNOWN_MS = 15 * MINUTE_MS;
// For the first estimate of a request, before one has shown what they cost.
const CHARACTERS_PER_TOKEN = 4;
const ASSUMED_OUTPUT_TOKENS = 2_000;

/** The usage-limit error in a refused response, or null for any other refusal. */
export async function usageLimit(response, now = Date.now()) {
  if (response.status !== 429) return null;
  const error = await errorBody(response);
  if (error?.type !== "usage_limit_reached" && error?.code !== "usage_limit_reached") return null;
  const resetsAt =
    typeof error.resets_at === "number"
      ? error.resets_at * 1000
      : typeof error.resets_in_seconds === "number"
        ? now + error.resets_in_seconds * 1000
        : null;
  return { resetsAt: Number.isFinite(resetsAt) && resetsAt > now ? Math.round(resetsAt) : null };
}

export function limitedUntil(resetsAt, now = Date.now()) {
  if (resetsAt === null) return now + LIMIT_UNKNOWN_MS;
  return Math.min(resetsAt, now + LIMIT_MAX_MS);
}

async function errorBody(response) {
  try {
    return (await response.clone().json())?.error ?? null;
  } catch {
    return null;
  }
}

/**
 * The request without reasoning another OpenAI organization encrypted.
 *
 * Encrypted reasoning can only be read by the organization that produced it, so
 * a conversation that moves between the login and the key leaves the earlier
 * reasoning behind. Items lose their ids too: an id can point at the reasoning
 * that was dropped. Returns null when nothing was dropped, or when the
 * conversation rests on an encrypted summary that cannot be left out.
 */
export function withoutForeignReasoning(body, foreign) {
  if (!Array.isArray(body?.input)) return null;
  if (body.input.some((item) => item?.type === "compaction" && foreign.has(item.encrypted_content)))
    return null;
  const kept = body.input.filter(
    (item) => !(item?.type === "reasoning" && foreign.has(item.encrypted_content))
  );
  if (kept.length === body.input.length) return null;
  return {
    ...body,
    input: kept.map((item) => {
      if (item?.type === "reasoning" || item?.type === "compaction" || !item?.id) return item;
      const { id: _id, ...rest } = item;
      return rest;
    }),
  };
}

function encryptedContents(body) {
  if (!Array.isArray(body?.input)) return [];
  return body.input
    .map((item) => item?.encrypted_content)
    .filter((value) => typeof value === "string");
}

/** Prices are per model and service tier: a catalog lists a model's faster tiers as extra models. */
export function priceKey(model, serviceTier) {
  return `${model}|${serviceTier ?? ""}`;
}

const bodyPriceKey = (body) => priceKey(body.model, body.service_tier);

/** What a response's usage costs at catalog prices, as OpenCode computes it; null without a price. */
export function usageCost(usage, prices) {
  const input = usage?.input_tokens ?? 0;
  const price =
    prices
      ?.filter((entry) => entry.tier?.type === "context" && input > entry.tier.size)
      .toSorted((a, b) => b.tier.size - a.tier.size)[0] ?? prices?.find((entry) => !entry.tier);
  if (!price) return null;
  const read = usage?.input_tokens_details?.cached_tokens ?? 0;
  const write = usage?.input_tokens_details?.cache_write_tokens ?? 0;
  const total =
    Math.max(0, input - read - write) * price.input +
    read * price.cache.read +
    write * price.cache.write +
    (usage?.output_tokens ?? 0) * price.output;
  return total / 1e6;
}

/** The response, reporting its usage as the event that carries it passes through. */
function withUsage(response, onUsage) {
  if (!response.body) return response;
  const decoder = new TextDecoder();
  let rest = "";
  const read = (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:") || !line.includes('"usage"')) continue;
      try {
        const event = JSON.parse(line.slice(5));
        const ended = ["response.completed", "response.incomplete", "response.failed"];
        if (ended.includes(event.type) && event.response?.usage) onUsage(event.response.usage);
      } catch {
        // Not an event this reads.
      }
    }
  };
  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        read(decoder.decode(chunk, { stream: true }));
        controller.enqueue(chunk);
      },
      flush: () => read("\n"),
    })
  );
  return new Response(body, { status: response.status, headers: response.headers });
}

/** The control plane's side of the fallback: grants, costs and switches. */
export async function requestFallback(body, env = process.env, fetchImpl = fetch) {
  const response = await fetchImpl(
    `${env.CONTROL_PLANE_URL}/sessions/${encodeURIComponent(sessionId(env))}/provider-auth/openai/api-key-fallback`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SANDBOX_AUTH_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    }
  );
  if (!response.ok) throw new Error(`API key fallback failed (${response.status})`);
  return response.json();
}

function isResponsesRequest(request) {
  return request.method === "POST" && new URL(request.url).pathname.endsWith("/responses");
}

/** The request's JSON body, which OpenCode compresses with zstd for ChatGPT by default. */
async function readBody(request) {
  try {
    const encoding = request.headers.get("content-encoding");
    if (!encoding) return await request.clone().json();
    const zlib = globalThis.process.getBuiltinModule("node:zlib");
    const decompress = { zstd: zlib.zstdDecompressSync, gzip: zlib.gunzipSync }[encoding];
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    return JSON.parse(new TextDecoder().decode(decompress(bytes)));
  } catch (error) {
    // The login's own answer stands.
    console.warn(`[openinspect] Unreadable OpenAI request: ${error?.message ?? error}`);
    return null;
  }
}

/** The same request with another body, sent uncompressed. */
function withBody(request, body) {
  const { url, method, signal } = request;
  const headers = new Headers(request.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Request(url, { method, headers, signal, body: JSON.stringify(body) });
}

function keyRequest(body, apiKey, signal) {
  return new Request(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function refusal(message) {
  return new Response(JSON.stringify({ error: { type: "usage_limit_reached", message } }), {
    status: 429,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Hooks that carry a turn on with the API key while the login is at its limit.
 *
 * The control plane is asked before every request made with the key and told what
 * each one cost before the next, so turning the fallback off or reaching the
 * daily limit takes effect at the next request. A request whose cost can't be
 * told (interrupted, or the sandbox ended first) keeps counting at its estimate.
 * Any failure to get the key leaves the login's own answer in place.
 */
export function openAIFallback({
  env = process.env,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  prices = new Map(),
} = {}) {
  let until = 0;
  let resetsAt = null;
  // The timeline says the run is on the key until told the login serves again,
  // and a restarted sandbox does not know which of the two it left behind.
  let loginReported = false;
  const lastCosts = new Map();
  // Reports on their way. The next request for the key waits for them, so they
  // can't arrive after it.
  const reporting = new Set();
  const track = (report) => {
    reporting.add(report);
    void report.finally(() => reporting.delete(report));
  };
  // Encrypted reasoning the other organization could not read.
  const foreign = new Set();
  // Responses the request hook supplied, which did not come from the login.
  const supplied = new WeakSet();
  const supply = (event, response) => {
    supplied.add(response);
    event.response = response;
  };

  // Costs the control plane hasn't confirmed. The next request for the key
  // carries them, so it can't be granted against an estimate already outrun.
  const unsettled = new Map();
  const settle = (requestId, costUsd) => {
    unsettled.set(requestId, costUsd);
    track(
      requestFallback({ type: "settle", requestId, costUsd }, env, fetchImpl).then(
        () => unsettled.delete(requestId),
        (error) => console.warn(`[openinspect] ${error?.message ?? error}`)
      )
    );
  };

  const estimate = (body) => {
    const last = lastCosts.get(bodyPriceKey(body));
    if (last !== undefined) return last;
    // Nothing is cached for the key yet, so the first request pays for all its input.
    return usageCost(
      {
        input_tokens: Math.ceil(JSON.stringify(body).length / CHARACTERS_PER_TOKEN),
        output_tokens: ASSUMED_OUTPUT_TOKENS,
      },
      prices.get(bodyPriceKey(body))
    );
  };

  const authorize = async (body) => {
    await Promise.all(reporting);
    const costs = [...unsettled].map(([requestId, costUsd]) => ({ requestId, costUsd }));
    try {
      const answer = await requestFallback(
        { type: "request_key", resetsAt, estimateUsd: estimate(body), costs },
        env,
        fetchImpl
      );
      for (const { requestId } of costs) unsettled.delete(requestId);
      return answer;
    } catch (error) {
      console.warn(`[openinspect] ${error?.message ?? error}`);
      return null;
    }
  };

  /** Send once more without reasoning the receiving organization rejected. */
  const resendWithoutForeign = async (response, body, send) => {
    if (response.status !== 400) return response;
    if ((await errorBody(response))?.code !== "invalid_encrypted_content") return response;
    for (const value of encryptedContents(body)) foreign.add(value);
    const stripped = withoutForeignReasoning(body, foreign);
    return stripped ? send(stripped) : response;
  };

  const sendWithKey = async (body, grant, signal) => {
    const send = (payload) => fetchImpl(keyRequest(payload, grant.apiKey, signal));
    const first = withoutForeignReasoning(body, foreign) ?? body;
    let response;
    try {
      response = await resendWithoutForeign(await send(first), first, send);
    } catch (error) {
      // OpenCode retries a 503, which asks for the key again.
      const message = `OpenAI API request failed: ${error?.message ?? error}`;
      return Response.json({ error: { message } }, { status: 503 });
    }
    if (!response.ok) {
      settle(grant.requestId, 0);
      return response;
    }
    return withUsage(response, (usage) => {
      const cost = usageCost(usage, prices.get(bodyPriceKey(body)));
      if (cost === null) return;
      lastCosts.set(bodyPriceKey(body), cost);
      settle(grant.requestId, cost);
    });
  };

  return {
    async request(event) {
      if (!isResponsesRequest(event.request)) return;
      const body = await readBody(event.request);
      if (!body) return;
      if (now() < until) {
        const grant = await authorize(body);
        if (grant?.granted) {
          supply(event, await sendWithKey(body, grant, event.request.signal));
          return;
        }
        // No key: let the login answer, which may serve again before its reset.
        until = 0;
      }
      const stripped = withoutForeignReasoning(body, foreign);
      if (stripped) event.request = withBody(event.request, stripped);
    },

    async response(event) {
      if (supplied.has(event.response) || !isResponsesRequest(event.request)) return;
      const limit = await usageLimit(event.response, now());
      if (limit) {
        const body = await readBody(event.request);
        if (!body) return;
        resetsAt = limit.resetsAt;
        const grant = await authorize(body);
        if (grant?.granted) {
          until = limitedUntil(resetsAt, now());
          loginReported = false;
          event.response = await sendWithKey(body, grant, event.request.signal);
        } else if (grant?.message) {
          event.response = refusal(grant.message);
        }
        return;
      }
      if (event.response.status === 400) {
        const body = await readBody(event.request);
        if (!body) return;
        event.response = await resendWithoutForeign(event.response, body, (payload) =>
          fetchImpl(withBody(event.request, payload))
        );
      }
      if (event.response.ok && !loginReported && now() >= until) {
        loginReported = true;
        track(
          requestFallback({ type: "account_restored" }, env, fetchImpl).catch(() => {
            loginReported = false;
          })
        );
      }
    },
  };
}

export default {
  id: "openinspect.provider-auth",
  setup: async (ctx) => {
    const managed = managedProviders();
    if (!managed.length) return;
    // OpenCode's OpenAI plugin reads the ChatGPT account once, from the
    // placeholder that has none, so send the brokered account.
    let chatgptAccountId = null;

    await ctx.integration.transform((editor) => {
      for (const entry of managed) {
        editor.method.update({
          integrationID: entry.provider,
          method: entry.method,
          authorize: async () => {
            throw new Error(`${entry.label} sign-in is managed by Open-Inspect settings`);
          },
          refresh: async (credential) => {
            const token = await fetchAccessToken(entry.provider, entry.label);
            if (entry.provider === "openai" && token.accountId) chatgptAccountId = token.accountId;
            return brokeredCredential(credential, entry.method.id, token);
          },
        });
      }
    });

    if (managed.some((entry) => entry.provider === "openai")) {
      // OpenCode zeroes ChatGPT-plan prices because the subscription pays.
      // Sessions still report the catalog price as the usage's API-equivalent
      // cost, as they did on OpenCode 1.x.
      const prices = new Map();
      await ctx.model.transform((models) => {
        const catalog = models.provider.get("openai")?.models;
        if (!catalog) return;
        for (const [id, model] of catalog) {
          prices.set(priceKey(model.modelID ?? id, model.body?.service_tier), model.cost);
        }
        for (const model of models.list("openai")) {
          const cost = catalog.get(model.id)?.cost;
          if (cost) models.update("openai", model.id, (draft) => void (draft.cost = cost));
        }
      });
      await ctx.session.hook(
        "model.request",
        (event) => {
          if (chatgptAccountId) event.headers["chatgpt-account-id"] = chatgptAccountId;
        },
        { providerID: "openai" }
      );
      if (process.env[FALLBACK_MARKER]) {
        // A refused WebSocket turn ends the run before the HTTP hooks see it.
        await ctx.provider.transform((providers) => {
          if (!providers.get("openai")) return;
          providers.update("openai", (draft) => {
            draft.settings = { ...draft.settings, transport: "http" };
          });
        });
        const fallback = openAIFallback({ prices });
        await ctx.session.hook("http.request", fallback.request, { providerID: "openai" });
        await ctx.session.hook("http.response", fallback.response, { providerID: "openai" });
      }
    }
  },
};
