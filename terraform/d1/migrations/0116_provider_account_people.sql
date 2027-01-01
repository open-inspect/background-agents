-- A ChatGPT account ID names a workspace, which every member shares, so two members' logins looked
-- like one account and the second replaced the first. external_user_id records the person within
-- external_account_id. It stays null for providers whose account ID already identifies the login,
-- and for accounts connected before this column existed until they are next reconnected.
ALTER TABLE model_provider_accounts ADD COLUMN external_user_id TEXT;

DROP INDEX idx_model_provider_accounts_external_identity;

-- COALESCE because nulls never conflict in a unique index.
CREATE UNIQUE INDEX idx_model_provider_accounts_external_identity
  ON model_provider_accounts(provider, external_account_id, COALESCE(external_user_id, ''))
  WHERE external_account_id IS NOT NULL AND archived_at IS NULL;
