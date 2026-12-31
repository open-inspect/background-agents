/**
 * Model provider connection status, and whether users may connect their own providers.
 */

import { Hono } from "hono";
import { userModelProviderSettingsSchema } from "@open-inspect/shared/types/provider-accounts";
import { createLogger } from "../logger";
import { parseBody } from "./body";
import {
  setUserModelProvidersEnabled,
  userModelProvidersEnabled,
} from "../db/user-model-providers";
import {
  getModelProviderConnectionStatuses,
  getModelProviderConnectionStatusesWithFields,
} from "../model-providers/connection-status";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import {
  ACTIVE_SELF,
  GITHUB_USER_OR_SERVICE_ROUTE,
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  activeGlobal,
  error,
  json,
  requirePermission,
} from "./shared";

const logger = createLogger("router:model-providers");

export const modelProviderRoutes = new Hono<ControlPlaneHonoEnv>();

// Same audience as GET /model-preferences: anyone who may see which models are
// enabled may see which providers can serve them. Per-field key details (masked secrets, non-secret
// values) are limited to callers who may read provider accounts.
modelProviderRoutes.get(
  "/model-providers",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: activeGlobal({
      actorlessGrants: [{ service: "slack-bot" }, { service: "github-bot" }],
    }),
    cacheControl: "private, no-store",
  }),
  (c) =>
    dispatch(c, async (_request, env, _params, ctx) => {
      try {
        const canReadFields =
          ctx.authorization?.permissions.includes("provider_accounts.read") ?? false;
        const providers = canReadFields
          ? await getModelProviderConnectionStatusesWithFields(ctx.db, env)
          : await getModelProviderConnectionStatuses(ctx.db, env);
        return json({ providers });
      } catch (e) {
        logger.error("Failed to get model provider status", {
          error: e instanceof Error ? e.message : String(e),
          request_id: ctx.request_id,
          trace_id: ctx.trace_id,
        });
        return error("Model provider status unavailable", 503);
      }
    })
);

// The caller's own connections only, with the same masked key details the workspace page shows.
modelProviderRoutes.get(
  "/me/model-providers",
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    authorization: ACTIVE_SELF,
    cacheControl: "private, no-store",
  }),
  (c) =>
    dispatch(c, async (_request, env, _params, ctx) =>
      json({
        providers: await getModelProviderConnectionStatusesWithFields(
          ctx.db,
          env,
          ctx.principal.userId
        ),
      })
    )
);

const SETTINGS_PATH = "/model-provider-settings";

modelProviderRoutes.get(
  SETTINGS_PATH,
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    authorization: ACTIVE_SELF,
    cacheControl: "private, no-store",
  }),
  (c) =>
    dispatch(c, async (_request, _env, _params, ctx) =>
      json({ userProvidersEnabled: await userModelProvidersEnabled(ctx.db) })
    )
);

modelProviderRoutes.put(
  SETTINGS_PATH,
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    authorization: requirePermission("provider_accounts.manage"),
    cacheControl: "private, no-store",
  }),
  (c) =>
    dispatch(c, async (request, _env, _params, ctx) => {
      const body = await parseBody(
        request,
        userModelProviderSettingsSchema,
        "Invalid model provider settings"
      );
      if (body instanceof Response) return body;
      await setUserModelProvidersEnabled(ctx.db, body.userProvidersEnabled, ctx.principal.userId);
      logger.info("model_provider_settings.updated", {
        event: "model_provider_settings.updated",
        user_providers_enabled: body.userProvidersEnabled,
        user_id: ctx.principal.userId,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
      return json(body);
    })
);
