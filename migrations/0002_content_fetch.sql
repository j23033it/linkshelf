-- Content retrieval is independent of AI processing (items.status/error/retry_count).
ALTER TABLE items ADD COLUMN fetch_status TEXT NOT NULL DEFAULT 'pending'
  CHECK (fetch_status IN ('pending','fetching','done','failed'));
ALTER TABLE items ADD COLUMN fetch_error TEXT;
ALTER TABLE items ADD COLUMN fetch_attempts INTEGER NOT NULL DEFAULT 0 CHECK (fetch_attempts >= 0);
ALTER TABLE items ADD COLUMN fetch_attempted_at INTEGER;
ALTER TABLE items ADD COLUMN fetched_at INTEGER;
ALTER TABLE items ADD COLUMN published_at INTEGER;
CREATE INDEX items_fetch_status_attempted_at ON items(fetch_status, fetch_attempted_at);
