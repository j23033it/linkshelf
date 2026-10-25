-- All timestamps are UTC Unix milliseconds. JSON arrays are stored as TEXT.
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  canonical_url TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('x', 'web')),
  source_title TEXT,
  author TEXT,
  site_name TEXT,
  content_text TEXT,
  quoted_content TEXT,
  thread_post_ids TEXT NOT NULL DEFAULT '[]',
  thread_partial INTEGER NOT NULL DEFAULT 0 CHECK (thread_partial IN (0,1)),
  image_urls TEXT NOT NULL DEFAULT '[]',
  title_summary TEXT,
  detail_summary TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed')),
  error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  source TEXT NOT NULL CHECK (source IN ('share','extension','web','karakeep')),
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);
CREATE INDEX items_created_at ON items(created_at DESC, id);
CREATE INDEX items_status_created_at ON items(status, created_at);
CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE item_tags (
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, tag_id)
);
CREATE INDEX item_tags_tag_id ON item_tags(tag_id, item_id);
CREATE TABLE lists (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '📁',
  description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE list_items (
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  added_by TEXT NOT NULL CHECK (added_by IN ('ai','user')),
  added_at INTEGER NOT NULL, PRIMARY KEY (list_id, item_id)
);
CREATE INDEX list_items_item_id ON list_items(item_id);
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ai_provider TEXT CHECK (ai_provider IN ('openai','google','deepseek')),
  ai_model TEXT, ai_api_key_encrypted TEXT, ai_api_key_last4 TEXT,
  daily_limit INTEGER NOT NULL DEFAULT 100 CHECK (daily_limit >= 0),
  cost_limit_1h REAL NOT NULL DEFAULT 0.5 CHECK (cost_limit_1h >= 0),
  cost_limit_24h REAL NOT NULL DEFAULT 2 CHECK (cost_limit_24h >= 0),
  price_input_per_mtok REAL, price_output_per_mtok REAL,
  ai_paused INTEGER NOT NULL DEFAULT 0 CHECK (ai_paused IN (0,1))
);
INSERT INTO settings(id) VALUES (1);
CREATE TABLE ai_usage (
  id TEXT PRIMARY KEY, item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  estimated_cost REAL NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX ai_usage_created_at ON ai_usage(created_at);
CREATE INDEX ai_usage_item_id ON ai_usage(item_id);
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  purpose TEXT NOT NULL UNIQUE CHECK (purpose IN ('ios','extension','mcp')),
  token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]', name TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, user_agent TEXT
);
CREATE INDEX sessions_expires_at ON sessions(expires_at);
CREATE TABLE auth_failures (
  id TEXT PRIMARY KEY, ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX auth_failures_ip_created_at ON auth_failures(ip_hash, created_at);
CREATE INDEX auth_failures_created_at ON auth_failures(created_at);
CREATE TABLE auth_options (
  id TEXT PRIMARY KEY, ip_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX auth_options_ip_created_at ON auth_options(ip_hash, created_at);
CREATE INDEX auth_options_created_at ON auth_options(created_at);
CREATE TABLE webauthn_challenges (
  id_hash TEXT PRIMARY KEY, challenge TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('setup','register','login')),
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX webauthn_challenges_expires_at ON webauthn_challenges(expires_at);
CREATE VIRTUAL TABLE items_fts USING fts5(
  title_summary, detail_summary, source_title, content_text, quoted_content,
  content='items', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER items_fts_insert AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid,title_summary,detail_summary,source_title,content_text,quoted_content)
  VALUES(new.rowid,new.title_summary,new.detail_summary,new.source_title,new.content_text,new.quoted_content);
END;
CREATE TRIGGER items_fts_delete AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts,rowid,title_summary,detail_summary,source_title,content_text,quoted_content)
  VALUES('delete',old.rowid,old.title_summary,old.detail_summary,old.source_title,old.content_text,old.quoted_content);
END;
CREATE TRIGGER items_fts_update AFTER UPDATE OF title_summary,detail_summary,source_title,content_text,quoted_content ON items BEGIN
  INSERT INTO items_fts(items_fts,rowid,title_summary,detail_summary,source_title,content_text,quoted_content)
  VALUES('delete',old.rowid,old.title_summary,old.detail_summary,old.source_title,old.content_text,old.quoted_content);
  INSERT INTO items_fts(rowid,title_summary,detail_summary,source_title,content_text,quoted_content)
  VALUES(new.rowid,new.title_summary,new.detail_summary,new.source_title,new.content_text,new.quoted_content);
END;
