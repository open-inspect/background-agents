/**
 * The API key fallback for a connected account at its usage limit.
 *
 * `/model-provider-account-defaults/:provider/api-key-fallback` reads and sets the daily amount;
 * `POST /sessions/:id/provider-auth/:provider/api-key-fallback` is the sandbox's side. The sandbox
 * asks before every request it sends with the key and reports what each one cost, so turning the
 * fallback off or reaching the daily amount stops the next request, not a later session. The key
 * leaves the control plane only on a grant, with Cache-Control: no-store.
 */

import { Hono } from "hono";
import { getModelProvider } from "@open-inspect/shared/model-providers";
import {
  apiKeyFallbackUpdateSchema,
  type ApiKeyFallbackStatus,
} from "@open-inspect/shared/types/provider-accounts";
import { z } from "zod";
import { generateId } from "../auth/crypto";
import { ApiKeyFallbackStore } from "../db/api-key-fallback";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import { readProviderApiKey } from "../db/provider-api-keys";
import { SessionIndexStore } from "../db/session-index";
import { createLogger } from "../logger";
import { providerAccountIneligibility } from "../model-provider-accounts/account-lifecycle-policy";
import { credentialFieldsToEnv } from "../model-providers/credential-env";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import type { ApiKeyFallbackSwitch } from "../session/api-key-fallback-service";
import { SessionInternalPaths } from "../session/contracts";
import type { SessionRuntimeClient } from "../session/runtime-client";
import type { Env } from "../types";
import { parseBody } from "./body";
import {
  error,
  json,
  NO_AUTHORIZATION,
  requirePermission,
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  SCM_AGNOSTIC_SANDBOX_ROUTE,
  type RequestContext,
  type SandboxRouteContext,
} from "./shared";
import { dispatchSession } from "./session-route";

const logger = createLogger("router:api-key-fallback");
/** The one provider whose runtime can move a running turn between an account and an API key. */
const FALLBACK_PROVIDER = "openai";

/** What an unpriced request counts for: a model missing from the catalog must not run for free. */
const UNPRICED_REQUEST_USD = 1;

const usdSchema = z.number().nonnegative().nullable().default(null);
const requestCostSchema = z.strictObject({
  requestId: z.string().min(1).max(64),
  costUsd: z.number().nonnegative(),
});
const sandboxRequestSchema = z.discriminatedUnion("type", [
  /**
   * Before each request on the key; `estimateUsd` is reserved until its cost is reported. `costs`
   * are earlier requests whose `settle` got no answer, booked before this one is judged.
   */
  z.strictObject({
    type: z.literal("request_key"),
    resetsAt: z.number().int().positive().nullable().default(null),
    estimateUsd: usdSchema,
    costs: z.array(requestCostSchema).default([]),
  }),
  /** What a granted request cost. */
  requestCostSchema.extend({ type: z.literal("settle") }),
  /** The connected account answers again. */
  z.strictObject({ type: z.literal("account_restored") }),
]);

export const apiKeyFallbackRoutes = new Hono<ControlPlaneHonoEnv>();

const SETTINGS_PATH = "/model-provider-account-defaults/:provider/api-key-fallback";

async function readStatus(ctx: RequestContext): Promise<ApiKeyFallbackStatus> {
  const store = new ApiKeyFallbackStore(ctx.db);
  const [dailyLimitUsd, spentTodayUsd] = await Promise.all([
    store.getDailyLimit(FALLBACK_PROVIDER),
    store.getSpentToday(FALLBACK_PROVIDER),
  ]);
  return { dailyLimitUsd, spentTodayUsd };
}

apiKeyFallbackRoutes.get(
  SETTINGS_PATH,
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    cacheControl: "private, no-store",
    authorization: requirePermission("provider_accounts.read"),
  }),
  (c) =>
    dispatch(c, async (_request, _env, params, ctx) => {
      if (params.provider !== FALLBACK_PROVIDER) return error("Unsupported provider", 400);
      return json(await readStatus(ctx));
    })
);

apiKeyFallbackRoutes.put(
  SETTINGS_PATH,
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    cacheControl: "private, no-store",
    authorization: requirePermission("provider_accounts.manage"),
  }),
  (c) =>
    dispatch(c, async (request, env, params, ctx) => {
      if (params.provider !== FALLBACK_PROVIDER) return error("Unsupported provider", 400);
      const body = await parseBody(request, apiKeyFallbackUpdateSchema, "Invalid daily limit");
      if (body instanceof Response) return body;
      if (body.dailyLimitUsd !== null && !(await readApiKey(env, ctx))) {
        return error("Add an OpenAI API key before turning the fallback on", 409);
      }
      await new ApiKeyFallbackStore(ctx.db).setDailyLimit(
        FALLBACK_PROVIDER,
        body.dailyLimitUsd,
        ctx.principal.userId
      );
      return json(await readStatus(ctx));
    })
);

/** The provider's default API key, or null when there is none or it cannot be read. */
async function readApiKey(env: Env, ctx: RequestContext): Promise<string | null> {
  const definition = getModelProvider(FALLBACK_PROVIDER);
  if (!definition?.apiKey) return null;
  try {
    const stored = await readProviderApiKey(ctx.db, env, FALLBACK_PROVIDER);
    if (!stored) return null;
    return credentialFieldsToEnv(definition.apiKey.fields, stored.fields).OPENAI_API_KEY ?? null;
  } catch (cause) {
    logger.error("api_key_fallback.key_unreadable", {
      event: "api_key_fallback.key_unreadable",
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
      error: cause instanceof Error ? cause : String(cause),
    });
    return null;
  }
}

async function handleSandboxRequest(
  request: Request,
  env: Env,
  params: { id: string; provider: string },
  ctx: SandboxRouteContext & { sessionRuntime: SessionRuntimeClient }
): Promise<Response> {
  const sessionId = params.id;
  if (params.provider !== FALLBACK_PROVIDER) return error("Unsupported provider", 400);
  const body = await parseBody(request, sandboxRequestSchema, "Invalid fallback request");
  if (body instanceof Response) return body;
  const store = new ApiKeyFallbackStore(ctx.db);
  const recordSwitch = (report: ApiKeyFallbackSwitch) =>
    ctx.sessionRuntime.fetch(sessionId, SessionInternalPaths.apiKeyFallback, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report),
    });
  if (body.type === "settle") {
    await store.settle(body.requestId, sessionId, body.costUsd);
    return json({ ok: true });
  }
  if (body.type === "account_restored") return recordSwitch({ to: "account" });
  for (const { requestId, costUsd } of body.costs) {
    await store.settle(requestId, sessionId, costUsd);
  }

  const binding = await new SessionIndexStore(ctx.db).getProviderAuthForProvider(
    sessionId,
    FALLBACK_PROVIDER
  );
  if (!binding || binding.authMode !== "provider_account") {
    return error("Session does not use a connected provider account", 409);
  }

  const refuse = (reason: string, message: string | null) => {
    logger.info("api_key_fallback.refused", {
      event: "api_key_fallback.refused",
      session_id: sessionId,
      reason,
    });
    return json({ granted: false, message });
  };
  // A disabled or archived account gets no new access, and the key standing in for it is access.
  const account = await new ModelProviderAccountStore(ctx.db).getById(binding.providerAccountId);
  const ineligibility = account ? providerAccountIneligibility(account, "active_use") : "missing";
  if (ineligibility) return refuse(`account_${ineligibility}`, null);
  const dailyLimitUsd = await store.getDailyLimit(FALLBACK_PROVIDER);
  // Without a message the sandbox shows the provider's own usage-limit error, as with no fallback.
  if (dailyLimitUsd === null) return refuse("off", null);
  const apiKey = await readApiKey(env, ctx);
  if (!apiKey) {
    return refuse(
      "no_key",
      "ChatGPT usage limit reached, and there is no usable OpenAI API key to fall back to. Add one under Settings > Model Providers."
    );
  }
  const requestId = generateId();
  const reserved = await store.reserve({
    id: requestId,
    provider: FALLBACK_PROVIDER,
    sessionId,
    reservedUsd: body.estimateUsd ?? UNPRICED_REQUEST_USD,
  });
  if (!reserved) {
    return refuse(
      "daily_limit",
      `ChatGPT usage limit reached, and today's $${dailyLimitUsd.toFixed(2)} for the OpenAI API key fallback is used up. Raise it under Settings > Model Providers, or wait for the ChatGPT limit to reset.`
    );
  }
  // The timeline must say which login a run used, so no key goes out unrecorded.
  const recorded = await recordSwitch({
    to: "api_key",
    sandboxId: ctx.principal.sandboxId ?? "",
    resetsAt: body.resetsAt,
  }).catch((cause: unknown) => {
    logger.error("api_key_fallback.record_failed", {
      event: "api_key_fallback.record_failed",
      session_id: sessionId,
      error: cause instanceof Error ? cause : String(cause),
    });
    return null;
  });
  // The sandbox never learns this request's id, so only this side can release its reservation.
  if (!recorded?.ok) {
    await store.settle(requestId, sessionId, 0);
    return error("Could not record the API key fallback", 503);
  }
  logger.info("api_key_fallback.granted", {
    event: "api_key_fallback.granted",
    session_id: sessionId,
    provider_account_id: binding.providerAccountId,
    fallback_request_id: requestId,
  });
  return json({ granted: true, apiKey, requestId });
}

apiKeyFallbackRoutes.post(
  "/sessions/:id/provider-auth/:provider/api-key-fallback",
  admit({
    ...SCM_AGNOSTIC_SANDBOX_ROUTE,
    cacheControl: "no-store",
    authorization: NO_AUTHORIZATION,
  }),
  (c) => dispatchSession(c, handleSandboxRequest)
);
