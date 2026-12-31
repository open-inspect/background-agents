import { admissionRulesSchema, emptyAdmissionRules } from "@open-inspect/shared/admission-settings";
import {
  DEFAULT_ENABLED_MODELS,
  isValidModel,
  normalizeModelId,
  normalizeValidModels,
  type ValidModel,
} from "@open-inspect/shared/models";
import { PERMISSION_IDS } from "@open-inspect/shared/rbac";
import {
  isOAuthClientIdUrl,
  personalAccessTokenPolicySchema,
} from "@open-inspect/shared/types/personal-access-tokens";
import { z } from "zod";
import {
  DEFAULT_KEYBOARD_SHORTCUTS,
  KEYBOARD_SHORTCUT_PREFERENCES_VERSION,
  keyboardShortcutPreferencesSchema,
} from "@open-inspect/shared/types/keyboard-shortcuts";
import { integrationSettingsSchemas } from "@open-inspect/shared/types/integrations";
import { defineSetting, type SettingDefinition } from "./settings-store";

/**
 * Categories of the settings defined here, besides the integration IDs, which are categories too.
 * Within a scope, `(category, key)` names one row.
 */
export const SETTING_CATEGORIES = {
  security: "security",
  models: "models",
  preferences: "preferences",
} as const;

/** Sign-in rules managed in the UI, added to the deployment's. None until an administrator saves some. */
export const ADMISSION_RULES_SETTING = defineSetting({
  category: SETTING_CATEGORIES.security,
  key: "admission_rules",
  schema: admissionRulesSchema,
  defaultValue: emptyAdmissionRules,
});

/** A canonical ID from the current catalog. */
const enabledModelId = z.custom<ValidModel>(
  (id) => typeof id === "string" && isValidModel(id) && normalizeModelId(id) === id,
  "Invalid canonical model ID"
);

/**
 * The models members may pick. On read, retired entries are dropped, and a value with nothing
 * usable left reads as the default catalog.
 */
export const ENABLED_MODELS_SETTING = defineSetting<ValidModel[]>({
  category: SETTING_CATEGORIES.models,
  key: "enabled_models",
  schema: z.array(enabledModelId).min(1),
  storedSchema: z.unknown().transform((stored) => {
    const ids = z.array(z.string()).safeParse(stored);
    const models = normalizeValidModels(ids.success ? ids.data : []);
    return models.length > 0 ? models : [...DEFAULT_ENABLED_MODELS];
  }),
  defaultValue: () => [...DEFAULT_ENABLED_MODELS],
  unreadableReadsAsDefault: true,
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

const apiAccessPolicySchema = personalAccessTokenPolicySchema.required().transform((policy) => ({
  ...policy,
  allowedPermissions:
    policy.allowedPermissions === null
      ? null
      : PERMISSION_IDS.filter((id) => policy.allowedPermissions!.includes(id)),
}));

/**
 * The workspace's rules for personal access tokens, OAuth sign-in, and the hosted MCP server.
 * A null limit means no restriction beyond the system's own. Required, because the unrestricted
 * default would turn everything back on if the row were lost.
 */
export const API_ACCESS_POLICY_SETTING = defineSetting<z.output<typeof apiAccessPolicySchema>>({
  category: SETTING_CATEGORIES.security,
  key: "api_access_policy",
  schema: apiAccessPolicySchema,
  storedSchema: z.object({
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
  required: true,
});

function integrationSettingDefinition(integrationId: keyof typeof integrationSettingsSchemas) {
  const levels = integrationSettingsSchemas[integrationId];
  const overrides: z.ZodType<object> = levels.repo;
  return defineSetting<object>({
    category: integrationId,
    key: "config",
    schema: levels.global,
    scopeSchemas: { repo: overrides, environment: overrides },
    defaultValue: () => ({}),
    scopes: ["workspace", "repo", "environment"],
    writePolicy: "last_write_wins",
  });
}

/**
 * Each integration's main settings document (`scm` included), at `<integration id>/config`: global
 * at workspace scope, overrides at repo and environment scope. `IntegrationSettingsStore` adds the
 * rules that need more than the shape. An integration's ID is its category, so a further setting
 * of its own, single values included, is another key beside `config`.
 */
export const INTEGRATION_SETTINGS = Object.fromEntries(
  (Object.keys(integrationSettingsSchemas) as Array<keyof typeof integrationSettingsSchemas>).map(
    (id) => [id, integrationSettingDefinition(id)]
  )
) as Record<keyof typeof integrationSettingsSchemas, SettingDefinition<object>>;

/**
 * Whether a user's sessions include their personal memories. A bare boolean on purpose: session
 * queries compare the stored JSON exactly (`savedSettingIs`).
 */
export const INCLUDE_PERSONAL_MEMORIES_SETTING = defineSetting<boolean>({
  category: SETTING_CATEGORIES.preferences,
  key: "include_personal_memories",
  schema: z.boolean(),
  defaultValue: () => true,
  scopes: ["user"],
  writePolicy: "last_write_wins",
});

export const KEYBOARD_SHORTCUTS_SETTING = defineSetting({
  category: SETTING_CATEGORIES.preferences,
  key: "keyboard_shortcuts",
  schema: z.strictObject({
    version: z.literal(KEYBOARD_SHORTCUT_PREFERENCES_VERSION),
    shortcuts: keyboardShortcutPreferencesSchema,
  }),
  defaultValue: () => ({
    version: KEYBOARD_SHORTCUT_PREFERENCES_VERSION,
    shortcuts: DEFAULT_KEYBOARD_SHORTCUTS,
  }),
  scopes: ["user"],
  writePolicy: "last_write_wins",
});

/** Whether users may connect their own model providers, beside the workspace's. */
export const USER_MODEL_PROVIDERS_SETTING = defineSetting<boolean>({
  category: SETTING_CATEGORIES.models,
  key: "user_providers_enabled",
  schema: z.boolean(),
  defaultValue: () => true,
  writePolicy: "last_write_wins",
});

/** Every definition above; a test checks that all are listed and no two share a row. */
export const SETTING_DEFINITIONS: readonly SettingDefinition<unknown>[] = [
  ADMISSION_RULES_SETTING,
  ENABLED_MODELS_SETTING,
  API_ACCESS_POLICY_SETTING,
  INCLUDE_PERSONAL_MEMORIES_SETTING,
  KEYBOARD_SHORTCUTS_SETTING,
  USER_MODEL_PROVIDERS_SETTING,
  ...Object.values(INTEGRATION_SETTINGS),
];
