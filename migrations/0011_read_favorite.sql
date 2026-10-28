-- Read state and favorites. Existing bookmarks are treated as already read.
ALTER TABLE items ADD COLUMN read_at INTEGER;
ALTER TABLE items ADD COLUMN favorited_at INTEGER;
UPDATE items SET read_at=created_at;

CREATE INDEX items_unread_created_at ON items(created_at DESC, id DESC) WHERE read_at IS NULL;
CREATE INDEX items_favorites_created_at ON items(created_at DESC, id DESC) WHERE favorited_at IS NOT NULL;
