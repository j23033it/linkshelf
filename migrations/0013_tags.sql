-- Canonical tag keys, aliases from merged tag names, and a 60-second tag
-- suggestion cooldown. Keys are computed in JS (NFKC + lowercase + punctuation
-- stripping). Existing NULL keys are filled once at deploy time by
-- migration/cleanup-existing.ts; new imports set name_key inline. Worker code
-- stays tolerant of NULL keys because the script may run slightly later.
ALTER TABLE tags ADD COLUMN name_key TEXT;
CREATE UNIQUE INDEX tags_name_key ON tags(name_key) WHERE name_key IS NOT NULL;

CREATE TABLE tag_aliases (
  alias_key TEXT PRIMARY KEY,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE
);
CREATE INDEX tag_aliases_tag_id ON tag_aliases(tag_id);

ALTER TABLE settings ADD COLUMN tag_suggested_at INTEGER NOT NULL DEFAULT 0 CHECK (tag_suggested_at>=0);

-- Recreate ai_usage to allow the tag_suggest purpose, following 0008: keep
-- every row, constraint, foreign key and index.
CREATE TABLE ai_usage_next (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  estimated_cost REAL NOT NULL,
  created_at INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  unknown_tokens INTEGER NOT NULL DEFAULT 0,
  operation_id TEXT,
  purpose TEXT NOT NULL DEFAULT 'summary' CHECK (purpose IN ('summary','test','tag_suggest')),
  state TEXT NOT NULL DEFAULT 'settled' CHECK (state IN ('reserved','settled','uncertain')),
  exempt_limits INTEGER NOT NULL DEFAULT 0 CHECK (exempt_limits IN (0,1)),
  error TEXT,
  service_slot TEXT NOT NULL DEFAULT 'primary' CHECK (service_slot IN ('primary','fallback')),
  unknown_usage_paths TEXT CHECK (unknown_usage_paths IS NULL OR (json_valid(unknown_usage_paths)
    AND json_type(unknown_usage_paths)='array' AND length(unknown_usage_paths)<=2200))
);
INSERT INTO ai_usage_next (id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,
  cached_input_tokens,cache_write_tokens,unknown_tokens,operation_id,purpose,state,exempt_limits,error,
  service_slot,unknown_usage_paths)
SELECT id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,
  cached_input_tokens,cache_write_tokens,unknown_tokens,operation_id,purpose,state,exempt_limits,error,
  service_slot,unknown_usage_paths
FROM ai_usage;
DROP TABLE ai_usage;
ALTER TABLE ai_usage_next RENAME TO ai_usage;
CREATE INDEX ai_usage_created_at ON ai_usage(created_at);
CREATE INDEX ai_usage_item_id ON ai_usage(item_id);
CREATE INDEX ai_usage_operation_id ON ai_usage(operation_id);
CREATE INDEX ai_usage_state_created_at ON ai_usage(state, created_at);
CREATE INDEX ai_usage_purpose_created_at ON ai_usage(purpose, created_at);
