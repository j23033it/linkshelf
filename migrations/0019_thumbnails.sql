ALTER TABLE items ADD COLUMN thumbnail_url TEXT;
ALTER TABLE items ADD COLUMN thumbnail_checked_at INTEGER;
CREATE TABLE thumbnail_attempts (item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE);
