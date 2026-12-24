-- A generic store for settings. Each row is one setting, addressed by (setting_category, key)
-- and by what it applies to: (scope_type, scope_id). The workspace has no ID, so its scope_id
-- is ''; a repository, environment, team, or user row names that thing. The value is a JSON
-- document whose shape belongs to the code that owns the setting, so a new setting, or a new
-- scope for one, needs no new table or column. The code also owns the list of scope types, so
-- adding one does not rebuild the table.
--
-- A setting with no row is not an error: every caller names an implicit default that applies
-- until a value is saved, and a read of a missing row is a read of that default at version 0.
-- Rows are therefore only ever written by an edit, and `version` starts at 1 and advances by
-- one with every change. A writer names the version it read (0 when it read the default),
-- which is how concurrent edits are detected. The exception is a setting its owner requires to
-- exist, whose row this migration seeds, at version 0 if it was never edited.
--
-- scope_id has no foreign key, so whatever deletes or merges a repository, environment, team,
-- or user also has to delete or move its rows.
CREATE TABLE settings (
  scope_type TEXT NOT NULL DEFAULT 'workspace' CHECK (scope_type <> ''),
  scope_id TEXT NOT NULL DEFAULT '',
  setting_category TEXT NOT NULL CHECK (setting_category <> ''),
  key TEXT NOT NULL CHECK (key <> ''),
  value_json TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 0),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by_user_id_snapshot TEXT,
  PRIMARY KEY (scope_type, scope_id, setting_category, key),
  CHECK ((scope_type = 'workspace') = (scope_id = ''))
);

-- workspace_admission_policy (0093) is replaced by the security/admission_rules setting. Its
-- default is the empty rule set that 0093 seeded, so only a policy that was edited carries over,
-- and it keeps its revision as its version.
INSERT INTO settings
  (setting_category, key, value_json, version, created_at, updated_at, updated_by_user_id_snapshot)
SELECT
  'security',
  'admission_rules',
  rules_json,
  CASE WHEN revision >= 1 THEN revision ELSE 1 END,
  COALESCE(updated_at, 0),
  COALESCE(updated_at, 0),
  updated_by_user_id_snapshot
FROM workspace_admission_policy
WHERE revision > 0
  OR rules_json <> '{"allowedGitHubUsers":[],"allowedEmails":[],"allowedEmailDomains":[],"allowedGitHubOrganizations":[]}';

DROP TABLE workspace_admission_policy;

-- model_preferences (0006, 0078) becomes models/enabled_models. The value is copied as is: one
-- that cannot be read still reads as the default catalog, and the next save replaces it.
INSERT INTO settings
  (setting_category, key, value_json, version, created_at, updated_at)
SELECT
  'models',
  'enabled_models',
  enabled_models,
  CASE WHEN revision >= 1 THEN revision ELSE 1 END,
  updated_at,
  updated_at
FROM model_preferences
WHERE id = 'global';

DROP TABLE model_preferences;

-- workspace_personal_access_token_policy (0097, 0107, 0108) becomes security/api_access_policy.
-- The row is required, so the one 0097 seeded carries over even if never edited. It keeps its
-- revision, so that pending authorization codes and open editors still name the policy they saw.
INSERT INTO settings
  (setting_category, key, value_json, version, created_at, updated_at, updated_by_user_id_snapshot)
SELECT
  'security',
  'api_access_policy',
  '{"enabled":' || CASE WHEN enabled = 1 THEN 'true' ELSE 'false' END
    || ',"mcpEnabled":' || CASE WHEN mcp_enabled = 1 THEN 'true' ELSE 'false' END
    || ',"oauthEnabled":' || CASE WHEN oauth_enabled = 1 THEN 'true' ELSE 'false' END
    || ',"maxLifetimeDays":' || COALESCE(CAST(max_lifetime_days AS TEXT), 'null')
    || ',"allowedPermissions":' || COALESCE(allowed_permissions_json, 'null')
    || ',"oauthClientIds":' || COALESCE(oauth_client_ids_json, 'null')
    || '}',
  revision,
  COALESCE(updated_at, 0),
  COALESCE(updated_at, 0),
  updated_by_user_id_snapshot
FROM workspace_personal_access_token_policy
WHERE id = 1;

DROP TABLE workspace_personal_access_token_policy;

-- integration_settings (0007, which also holds `scm`) and its repo and environment overrides
-- (0007, 0038) become integrations/<integration_id> at workspace, repo, and environment scope.
INSERT INTO settings
  (setting_category, key, value_json, version, created_at, updated_at)
SELECT 'integrations', integration_id, settings, 1, created_at, updated_at
FROM integration_settings;

-- Repository IDs are written and looked up in lower case, so a row in any other case was never
-- applied and is left behind.
INSERT INTO settings
  (scope_type, scope_id, setting_category, key, value_json, version, created_at, updated_at)
SELECT 'repo', repo, 'integrations', integration_id, settings, 1, created_at, updated_at
FROM integration_repo_settings
WHERE repo = LOWER(repo);

INSERT INTO settings
  (scope_type, scope_id, setting_category, key, value_json, version, created_at, updated_at)
SELECT 'environment', environment_id, 'integrations', integration_id, settings, 1,
  created_at, updated_at
FROM integration_environment_settings;

DROP TABLE integration_settings;
DROP TABLE integration_repo_settings;
DROP TABLE integration_environment_settings;

-- memory_preferences (0084) and keyboard_shortcut_preferences (0067) become user-scoped
-- preferences. The memory document must match what the store writes byte for byte, because
-- session queries compare it.
INSERT INTO settings
  (scope_type, scope_id, setting_category, key, value_json, version, created_at, updated_at,
   updated_by_user_id_snapshot)
SELECT 'user', user_id, 'preferences', 'memory',
  CASE WHEN include_personal_memories = 1 THEN '{"includePersonalMemories":true}'
    ELSE '{"includePersonalMemories":false}' END,
  1, updated_at, updated_at, user_id
FROM memory_preferences;

INSERT INTO settings
  (scope_type, scope_id, setting_category, key, value_json, version, created_at, updated_at,
   updated_by_user_id_snapshot)
SELECT 'user', user_id, 'preferences', 'keyboard_shortcuts', shortcuts, 1, updated_at,
  updated_at, user_id
FROM keyboard_shortcut_preferences;

DROP TABLE memory_preferences;
DROP TABLE keyboard_shortcut_preferences;
