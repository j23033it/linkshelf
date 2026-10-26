-- Reservations and item leases survive CPU termination. Never discard unknown costs.
ALTER TABLE items ADD COLUMN ai_claim_id TEXT;
ALTER TABLE items ADD COLUMN ai_started_at INTEGER;
ALTER TABLE items ADD COLUMN ai_runs INTEGER NOT NULL DEFAULT 0 CHECK (ai_runs >= 0);
ALTER TABLE items ADD COLUMN ai_retryable INTEGER NOT NULL DEFAULT 1 CHECK (ai_retryable IN (0,1));
ALTER TABLE items ADD COLUMN fetch_retryable INTEGER NOT NULL DEFAULT 1 CHECK (fetch_retryable IN (0,1));
ALTER TABLE items ADD COLUMN job_enqueued_at INTEGER;
CREATE INDEX items_ai_started_at ON items(status, ai_started_at);
CREATE INDEX items_job_enqueued_at ON items(job_enqueued_at);
ALTER TABLE settings ADD COLUMN ai_config_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN ai_pause_reason TEXT;
ALTER TABLE settings ADD COLUMN ai_429_streak INTEGER NOT NULL DEFAULT 0;
CREATE TABLE ai_model_prices (
  provider TEXT NOT NULL CHECK (provider IN ('openai','google','deepseek')),
  model TEXT NOT NULL,
  input_per_mtok REAL NOT NULL CHECK (input_per_mtok BETWEEN 0.001 AND 1000000),
  cached_input_per_mtok REAL NOT NULL CHECK (cached_input_per_mtok >= 0 AND cached_input_per_mtok <= input_per_mtok),
  cache_write_per_mtok REAL NOT NULL CHECK (cache_write_per_mtok BETWEEN 0.001 AND 1000000),
  output_per_mtok REAL NOT NULL CHECK (output_per_mtok BETWEEN 0.001 AND 1000000),
  PRIMARY KEY (provider, model)
);
ALTER TABLE ai_usage ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN unknown_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_usage ADD COLUMN operation_id TEXT;
ALTER TABLE ai_usage ADD COLUMN purpose TEXT NOT NULL DEFAULT 'summary' CHECK (purpose IN ('summary','test'));
ALTER TABLE ai_usage ADD COLUMN state TEXT NOT NULL DEFAULT 'settled' CHECK (state IN ('reserved','settled','uncertain'));
ALTER TABLE ai_usage ADD COLUMN exempt_limits INTEGER NOT NULL DEFAULT 0 CHECK (exempt_limits IN (0,1));
ALTER TABLE ai_usage ADD COLUMN error TEXT;
CREATE INDEX ai_usage_operation_id ON ai_usage(operation_id);
CREATE INDEX ai_usage_state_created_at ON ai_usage(state, created_at);
CREATE INDEX ai_usage_purpose_created_at ON ai_usage(purpose, created_at);
