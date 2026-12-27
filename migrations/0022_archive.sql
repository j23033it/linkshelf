ALTER TABLE items ADD COLUMN archived_at INTEGER;
CREATE INDEX items_home_created_at ON items(created_at DESC, id DESC) WHERE archived_at IS NULL;
CREATE INDEX items_home_unread_created_at ON items(created_at DESC, id DESC) WHERE archived_at IS NULL AND read_at IS NULL;
