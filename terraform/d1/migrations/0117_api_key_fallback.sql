-- The API key fallback: when a connected account reaches its usage limit, its
-- sessions carry on with the provider's default API key, up to a daily amount.
-- A row turns the fallback on for a provider; no row means it is off.
CREATE TABLE model_provider_api_key_fallbacks (
  provider        TEXT PRIMARY KEY,
  daily_limit_usd REAL NOT NULL CHECK (daily_limit_usd > 0),
  updated_by      TEXT,
  updated_at      INTEGER NOT NULL
);

-- One row per model request allowed on the key. It counts at reserved_usd until
-- the sandbox reports what the request cost, so a report that never arrives
-- still uses up the daily amount. session_id has no foreign key on purpose:
-- deleting a session doesn't undo what the provider billed.
-- day_index is epoch milliseconds / 86400000.
CREATE TABLE model_provider_api_key_fallback_requests (
  id           TEXT PRIMARY KEY,
  provider     TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  day_index    INTEGER NOT NULL,
  reserved_usd REAL NOT NULL CHECK (reserved_usd >= 0),
  cost_usd     REAL CHECK (cost_usd >= 0),
  created_at   INTEGER NOT NULL
);

CREATE INDEX idx_api_key_fallback_requests_day
  ON model_provider_api_key_fallback_requests(provider, day_index);
