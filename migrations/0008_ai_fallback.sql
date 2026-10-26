-- Extend provider CHECK constraints; existing ai_* settings become the primary slot.
CREATE TABLE settings_next (
  id INTEGER PRIMARY KEY CHECK (id=1),
  ai_provider TEXT DEFAULT 'google' CHECK (ai_provider IN ('openai','google','deepseek','engy')),
  ai_model TEXT DEFAULT 'gemini-2.5-flash-lite', ai_api_key_encrypted TEXT, ai_api_key_last4 TEXT,
  daily_limit INTEGER NOT NULL DEFAULT 100 CHECK (daily_limit>=0),
  cost_limit_1h REAL NOT NULL DEFAULT 0.5 CHECK (cost_limit_1h>=0),
  cost_limit_24h REAL NOT NULL DEFAULT 2 CHECK (cost_limit_24h>=0),
  price_input_per_mtok REAL, price_output_per_mtok REAL,
  ai_paused INTEGER NOT NULL DEFAULT 0 CHECK (ai_paused IN (0,1)),
  ai_config_version INTEGER NOT NULL DEFAULT 0, ai_pause_reason TEXT,
  ai_429_streak INTEGER NOT NULL DEFAULT 0, migration_requeued_at INTEGER,
  fx_cooldown_until INTEGER NOT NULL DEFAULT 0 CHECK (fx_cooldown_until>=0),
  ai_fallback_provider TEXT DEFAULT 'engy' CHECK (ai_fallback_provider IN ('openai','google','deepseek','engy')),
  ai_fallback_model TEXT DEFAULT 'deepseek-v4.1-flash-1017',
  ai_fallback_api_key_encrypted TEXT, ai_fallback_api_key_last4 TEXT,
  ai_primary_cooldown_until INTEGER NOT NULL DEFAULT 0 CHECK (ai_primary_cooldown_until>=0),
  migration_exempt_reserved_cost REAL NOT NULL DEFAULT 0 CHECK (migration_exempt_reserved_cost>=0)
);
INSERT INTO settings_next (id,ai_provider,ai_model,ai_api_key_encrypted,ai_api_key_last4,
  daily_limit,cost_limit_1h,cost_limit_24h,price_input_per_mtok,price_output_per_mtok,
  ai_paused,ai_config_version,ai_pause_reason,ai_429_streak,migration_requeued_at,fx_cooldown_until)
SELECT id,CASE WHEN ai_provider IS NULL AND ai_model IS NULL AND ai_api_key_encrypted IS NULL THEN 'google' ELSE ai_provider END,
  CASE WHEN ai_provider IS NULL AND ai_model IS NULL AND ai_api_key_encrypted IS NULL THEN 'gemini-2.5-flash-lite' ELSE ai_model END,
  ai_api_key_encrypted,ai_api_key_last4,daily_limit,cost_limit_1h,cost_limit_24h,price_input_per_mtok,price_output_per_mtok,
  ai_paused,ai_config_version,ai_pause_reason,ai_429_streak,migration_requeued_at,fx_cooldown_until FROM settings;
DROP TABLE settings;
ALTER TABLE settings_next RENAME TO settings;

CREATE TABLE ai_model_prices_next (
  provider TEXT NOT NULL CHECK (provider IN ('openai','google','deepseek','engy')),
  model TEXT NOT NULL,
  input_per_mtok REAL NOT NULL CHECK (input_per_mtok BETWEEN 0.001 AND 1000000),
  cached_input_per_mtok REAL NOT NULL CHECK (cached_input_per_mtok>=0 AND cached_input_per_mtok<=input_per_mtok),
  cache_write_per_mtok REAL NOT NULL CHECK (cache_write_per_mtok BETWEEN 0.001 AND 1000000),
  output_per_mtok REAL NOT NULL CHECK (output_per_mtok BETWEEN 0.001 AND 1000000),
  PRIMARY KEY (provider,model)
);
INSERT INTO ai_model_prices_next SELECT * FROM ai_model_prices;
DROP TABLE ai_model_prices;
ALTER TABLE ai_model_prices_next RENAME TO ai_model_prices;
ALTER TABLE ai_usage ADD COLUMN service_slot TEXT NOT NULL DEFAULT 'primary' CHECK (service_slot IN ('primary','fallback'));
ALTER TABLE items ADD COLUMN ai_call_count INTEGER NOT NULL DEFAULT 0 CHECK (ai_call_count>=0);
-- Existing reservations are conservatively counted; old initial estimates are unavailable.
UPDATE items SET ai_call_count=(SELECT COUNT(*) FROM ai_usage WHERE item_id=items.id AND purpose='summary');
UPDATE settings SET migration_exempt_reserved_cost=(SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE exempt_limits=1);
