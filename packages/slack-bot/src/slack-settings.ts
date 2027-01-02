import type { SlackGlobalConfig } from "@open-inspect/shared/types/integrations";
import { DEFAULT_HARNESS, harnessIdSchema, type HarnessId } from "@open-inspect/shared/harnesses";
import { getValidModelOrReplacement, isValidModel } from "@open-inspect/shared/models";
import { z } from "zod";
import { signedControlPlaneFetch } from "./internal-auth";
import { createLogger } from "./logger";
import type { Env } from "./types";

const log = createLogger("slack-settings");

const slackSettingsResponseSchema = z.object({
  settings: z
    .object({
      defaults: z
        .object({
          harness: harnessIdSchema.default(DEFAULT_HARNESS),
          model: z.string().optional(),
          sessionInstructions: z.string().optional(),
        })
        .optional(),
    })
    .nullable(),
}) satisfies z.ZodType<{ settings: Pick<SlackGlobalConfig, "defaults"> | null }>;

export interface SlackSettings {
  /** Harness for new sessions; incompatible models are refused. */
  harness: HarnessId;
  defaultModel?: string;
  /** Set instead of `defaultModel` when that model is retired; see `resolveSlackDefaultModel`. */
  retiredDefaultReplacement?: string;
  sessionInstructions?: string;
}

// Shared by absent settings and App Home's display fallback.
const DEFAULT_SLACK_SETTINGS: SlackSettings = Object.freeze({ harness: DEFAULT_HARNESS });

/**
 * The workspace's default model, or undefined when the deployment default applies. A retired
 * default runs as its replacement only while that model is enabled: retiring a model does not
 * enable its replacement, and launches refuse a disabled default.
 */
export function resolveSlackDefaultModel(
  { defaultModel, retiredDefaultReplacement }: SlackSettings,
  enabledModels: readonly string[] | undefined
): string | undefined {
  if (defaultModel) return defaultModel;
  return retiredDefaultReplacement && enabledModels?.includes(retiredDefaultReplacement)
    ? retiredDefaultReplacement
    : undefined;
}

/** Fetch and normalize workspace Slack settings without blocking callers on failure. */
export async function getSlackSettings(env: Env, traceId?: string): Promise<SlackSettings> {
  return (await getAuthoritativeSlackSettings(env, traceId)) ?? DEFAULT_SLACK_SETTINGS;
}

/** Return null on failure, distinct from successfully reading absent settings. */
export async function getAuthoritativeSlackSettings(
  env: Env,
  traceId?: string
): Promise<SlackSettings | null> {
  try {
    const response = await signedControlPlaneFetch(env, {
      method: "GET",
      url: "https://internal/integration-settings/slack",
      traceId,
    });
    if (!response.ok) {
      log.warn("slack_settings.fetch_failed", {
        trace_id: traceId,
        http_status: response.status,
      });
      return null;
    }

    const parsed = slackSettingsResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      log.warn("slack_settings.invalid_response", { trace_id: traceId });
      return null;
    }
    const defaults = parsed.data.settings?.defaults;
    if (!defaults) return DEFAULT_SLACK_SETTINGS;
    const { harness, model, sessionInstructions: instructions } = defaults;
    return {
      harness,
      ...(model && isValidModel(model)
        ? { defaultModel: model }
        : { retiredDefaultReplacement: getValidModelOrReplacement(model) }),
      sessionInstructions: instructions?.trim() ? instructions : undefined,
    };
  } catch (error) {
    log.warn("slack_settings.fetch_error", {
      trace_id: traceId,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return null;
  }
}
