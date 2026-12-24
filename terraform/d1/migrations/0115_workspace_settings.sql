-- A generic store for workspace-wide settings. Each row is one setting, addressed by
-- (setting_category, key), holding a JSON document whose shape belongs to the code that owns
-- that setting, so a new setting is a new key rather than a new table or column.
--
-- A setting with no row is not an error: every caller names an implicit default that applies
-- until a value is saved, and a read of a missing row is a read of that default at version 0.
-- Rows are therefore only ever written by an edit, and `version` starts at 1 and advances by
-- one with every change. A writer names the version it read (0 when it read the default),
-- which is how concurrent edits are detected.
CREATE TABLE workspace_settings (
  setting_category TEXT NOT NULL CHECK (setting_category <> ''),
  key TEXT NOT NULL CHECK (key <> ''),
  value_json TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_user_id_snapshot TEXT,
  PRIMARY KEY (setting_category, key)
);

-- workspace_admission_policy (0093) is replaced by the security/admission_rules setting. Its
-- default is the empty rule set that 0093 seeded, so only a policy that was edited carries over,
-- and it keeps its revision as its version.
INSERT INTO workspace_settings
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

-- model_preferences (0006, 0078) becomes models/enabled_models. A row that is not a JSON list
-- already read as the default catalog, so it is not carried over.
INSERT INTO workspace_settings
  (setting_category, key, value_json, version, created_at, updated_at)
SELECT
  'models',
  'enabled_models',
  enabled_models,
  CASE WHEN revision >= 1 THEN revision ELSE 1 END,
  updated_at,
  updated_at
FROM model_preferences
WHERE id = 'global'
  AND enabled_models LIKE '[%]';

DROP TABLE model_preferences;

-- workspace_personal_access_token_policy (0097, 0107, 0108) becomes security/api_access_policy.
-- Its default is the row 0097 seeded, so only an edited policy carries over, keeping its revision
-- so that pending authorization codes and open editors still name the policy they saw.
INSERT INTO workspace_settings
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
  CASE WHEN revision >= 1 THEN revision ELSE 1 END,
  COALESCE(updated_at, 0),
  COALESCE(updated_at, 0),
  updated_by_user_id_snapshot
FROM workspace_personal_access_token_policy
WHERE id = 1
  AND (revision > 0 OR enabled = 0 OR mcp_enabled = 0 OR oauth_enabled = 0
    OR max_lifetime_days IS NOT NULL OR allowed_permissions_json IS NOT NULL
    OR oauth_client_ids_json IS NOT NULL);

DROP TABLE workspace_personal_access_token_policy;
