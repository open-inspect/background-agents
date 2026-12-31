-- Model provider connections can belong to one user. owner_user_id is NULL for a workspace
-- connection, which every session may use; a personal connection is used and managed only by its
-- owner. Credentials stay keyed by account, so they need no change.
ALTER TABLE model_provider_accounts ADD COLUMN owner_user_id TEXT REFERENCES users(id);

CREATE INDEX idx_model_provider_accounts_owner
  ON model_provider_accounts(owner_user_id, provider)
  WHERE owner_user_id IS NOT NULL;

-- Each owner holds its own slot for a provider identity.
DROP INDEX idx_model_provider_accounts_external_identity;
CREATE UNIQUE INDEX idx_model_provider_accounts_external_identity
  ON model_provider_accounts(COALESCE(owner_user_id, ''), provider, external_account_id)
  WHERE external_account_id IS NOT NULL AND archived_at IS NULL;

-- Defaults are now per owner. The workspace's owner_user_id is '', so the column can be part of
-- the primary key. SQLite cannot change a primary key in place, so the table is rebuilt.
DROP TRIGGER model_provider_accounts_protect_default;

CREATE TABLE model_provider_account_defaults_new (
  owner_user_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  unattended_mode TEXT NOT NULL DEFAULT 'provider_account',
  default_api_key_account_id TEXT REFERENCES model_provider_accounts(id),
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_user_id, provider),
  FOREIGN KEY (provider_account_id, provider)
    REFERENCES model_provider_accounts(id, provider),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
  CHECK (unattended_mode IN ('provider_account', 'api_key'))
);

INSERT INTO model_provider_account_defaults_new
  (owner_user_id, provider, provider_account_id, unattended_mode, default_api_key_account_id,
   created_by, updated_by, created_at, updated_at)
SELECT '', provider, provider_account_id, unattended_mode, default_api_key_account_id,
       created_by, updated_by, created_at, updated_at
FROM model_provider_account_defaults;

DROP TABLE model_provider_account_defaults;
ALTER TABLE model_provider_account_defaults_new RENAME TO model_provider_account_defaults;

CREATE TRIGGER model_provider_accounts_protect_default
BEFORE UPDATE OF status, archived_at ON model_provider_accounts
WHEN (NEW.status = 'disabled' OR NEW.archived_at IS NOT NULL)
  AND EXISTS (
    SELECT 1 FROM model_provider_account_defaults
    WHERE provider_account_id = OLD.id AND provider = OLD.provider
  )
BEGIN
  SELECT RAISE(ABORT, 'provider default account must remain active');
END;

-- A device or code authorization connects either a workspace account or one for user_id.
ALTER TABLE model_provider_account_authorizations
  ADD COLUMN personal INTEGER NOT NULL DEFAULT 0 CHECK (personal IN (0, 1));
