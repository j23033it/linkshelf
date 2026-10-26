-- Manual classification is authoritative, including an explicitly empty selection.
ALTER TABLE items ADD COLUMN tags_manual INTEGER NOT NULL DEFAULT 0 CHECK (tags_manual IN (0,1));
ALTER TABLE items ADD COLUMN lists_manual INTEGER NOT NULL DEFAULT 0 CHECK (lists_manual IN (0,1));

-- Both cursor columns must have the same descending order.
DROP INDEX items_created_at;
CREATE INDEX items_created_at_id ON items(created_at DESC, id DESC);
