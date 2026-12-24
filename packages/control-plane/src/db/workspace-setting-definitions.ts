import { admissionRulesSchema, emptyAdmissionRules } from "@open-inspect/shared/admission-settings";
import {
  DEFAULT_ENABLED_MODELS,
  normalizeValidModels,
  type ValidModel,
} from "@open-inspect/shared/models";
import { PERMISSION_IDS } from "@open-inspect/shared/rbac";
import { isOAuthClientIdUrl } from "@open-inspect/shared/types/personal-access-tokens";
import { z } from "zod";
import { defineWorkspaceSetting } from "./workspace-settings-store";

/**
 * Every setting kept in `workspace_settings`. `(category, key)` is the table's primary key, so
 * listing them together keeps two features from claiming the same one.
 */
export const WORKSPACE_SETTING_CATEGORIES = {
  security: "security",
  models: "models",
} as const;

/** Sign-in rules managed in the UI, added to the deployment's. None until an administrator saves some. */
export const ADMISSION_RULES_SETTING = defineWorkspaceSetting({
  category: WORKSPACE_SETTING_CATEGORIES.security,
  key: "admission_rules",
  schema: admissionRulesSchema,
  defaultValue: emptyAdmissionRules,
});

/**
 * The models members may pick. Retired or unreadable entries are dropped, and a list with nothing
 * usable left reads as the default catalog.
 */
export const ENABLED_MODELS_SETTING = defineWorkspaceSetting<ValidModel[]>({
  category: WORKSPACE_SETTING_CATEGORIES.models,
  key: "enabled_models",
  schema: z.unknown().transform((stored) => {
    const ids = z.array(z.string()).safeParse(stored);
    const models = normalizeValidModels(ids.success ? ids.data : []);
    return models.length > 0 ? models : [...DEFAULT_ENABLED_MODELS];
  }),
  defaultValue: () => [...DEFAULT_ENABLED_MODELS],
});

/**
 * Registered permissions in registry order. A stored ceiling naming a permission since removed
 * from the registry keeps the rest, rather than failing every token's authentication.
 */
const storedPermissionCeiling = z.array(z.unknown()).transform((stored) => {
  const named = new Set(stored);
  return PERMISSION_IDS.filter((permission) => named.has(permission));
});

/**
 * Entries are validated when written; one that no longer parses (the rules tightened since) is
 * dropped rather than failing every sign-in.
 */
const storedOAuthClientIds = z
  .array(z.unknown())
  .transform((stored) =>
    stored.filter((id): id is string => typeof id === "string" && isOAuthClientIdUrl(id))
  );

/**
 * The workspace's rules for personal access tokens, OAuth sign-in, and the hosted MCP server.
 * A null limit means no restriction beyond the system's own.
 */
export const API_ACCESS_POLICY_SETTING = defineWorkspaceSetting({
  category: WORKSPACE_SETTING_CATEGORIES.security,
  key: "api_access_policy",
  schema: z.object({
    enabled: z.boolean(),
    mcpEnabled: z.boolean(),
    oauthEnabled: z.boolean(),
    maxLifetimeDays: z.number().int().nullable(),
    allowedPermissions: storedPermissionCeiling.nullable(),
    oauthClientIds: storedOAuthClientIds.nullable(),
  }),
  defaultValue: () => ({
    enabled: true,
    mcpEnabled: true,
    oauthEnabled: true,
    maxLifetimeDays: null,
    allowedPermissions: null,
    oauthClientIds: null,
  }),
});
