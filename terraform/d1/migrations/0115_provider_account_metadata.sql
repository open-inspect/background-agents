-- Non-secret facts about the provider account behind a subscription connection
-- (email, organization, plan, display name), captured at connect and refreshed on
-- reconnect. JSON text; NULL for accounts that never reported any and for API keys.
ALTER TABLE model_provider_accounts ADD COLUMN metadata TEXT;
