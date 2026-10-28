CREATE TABLE item_refs(ref_key TEXT NOT NULL, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, PRIMARY KEY(ref_key,item_id));
CREATE INDEX item_refs_ref_key ON item_refs(ref_key);
CREATE TABLE item_keys(dedupe_key TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE);
ALTER TABLE items ADD COLUMN quote_target_id TEXT REFERENCES items(id) ON DELETE SET NULL;
CREATE TABLE item_addenda(id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, source_url TEXT NOT NULL, author TEXT, text TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER);
CREATE INDEX item_addenda_item_id ON item_addenda(item_id);
INSERT OR IGNORE INTO item_refs(ref_key,item_id)
SELECT 'x:' || ltrim(json_extract(CASE WHEN q.type='object' THEN q.value ELSE '{}' END,'$.post_id'),'0'), i.id
FROM items i, json_each(CASE WHEN json_valid(i.quoted_content) THEN i.quoted_content ELSE '[]' END) q
WHERE i.kind='x' AND json_type(CASE WHEN q.type='object' THEN q.value ELSE '{}' END,'$.post_id')='text'
AND length(json_extract(CASE WHEN q.type='object' THEN q.value ELSE '{}' END,'$.post_id')) BETWEEN 1 AND 20
AND json_extract(CASE WHEN q.type='object' THEN q.value ELSE '{}' END,'$.post_id') NOT GLOB '*[^0-9]*'
AND ltrim(json_extract(CASE WHEN q.type='object' THEN q.value ELSE '{}' END,'$.post_id'),'0')<>'';
