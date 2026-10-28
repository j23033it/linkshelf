-- Duplicate grouping. Every existing row is backfilled below; Cron still fills
-- any NULL key as a safety net.
ALTER TABLE items ADD COLUMN dedupe_key TEXT;
CREATE INDEX items_dedupe_key ON items(dedupe_key);

-- Same result as dedupeKey() in src/shared/url.ts:
--   X post  -> 'x:' || numeric ID (leading zeros removed)
--   web     -> 'web:' || host without 'www.'/port + path without one trailing
--              slash + query, where canonical_url is scheme://host[:port]/path[?query]
WITH parsed AS (
  SELECT id, canonical_url,
    substr(canonical_url, instr(canonical_url, '://') + 3) AS rest
  FROM items
), split AS (
  SELECT id, canonical_url, rest,
    CASE
      WHEN instr(rest, '/') = 0 THEN instr(rest, '?')
      WHEN instr(rest, '?') = 0 THEN instr(rest, '/')
      WHEN instr(rest, '/') < instr(rest, '?') THEN instr(rest, '/')
      ELSE instr(rest, '?')
    END AS split_at
  FROM parsed
), split2 AS (
  SELECT id, canonical_url,
    CASE WHEN split_at = 0 THEN rest ELSE substr(rest, 1, split_at - 1) END AS authority,
    CASE WHEN split_at = 0 THEN '' ELSE substr(rest, split_at) END AS path_query
  FROM split
), split3 AS (
  SELECT id, canonical_url, authority,
    CASE WHEN instr(path_query, '?') = 0 THEN path_query
      ELSE substr(path_query, 1, instr(path_query, '?') - 1) END AS path,
    CASE WHEN instr(path_query, '?') = 0 THEN ''
      ELSE substr(path_query, instr(path_query, '?')) END AS query
  FROM split2
), norm AS (
  SELECT id,
    CASE WHEN canonical_url GLOB 'https://x.com/i/status/[0-9]*'
      THEN CASE WHEN substr(canonical_url, -1) = '/'
        THEN substr(canonical_url, 24, length(canonical_url) - 24)
        ELSE substr(canonical_url, 24) END
      ELSE '' END AS xid,
    'web:' ||
      (CASE WHEN substr(lower(authority), 1, 4) = 'www.' THEN substr(lower(authority), 5)
        ELSE lower(authority) END) ||
      (CASE WHEN substr(path, -1) = '/' THEN substr(path, 1, length(path) - 1)
        ELSE path END) ||
      query AS webkey
  FROM split3
)
UPDATE items SET dedupe_key = (
  SELECT CASE WHEN length(xid) BETWEEN 1 AND 20 AND xid NOT GLOB '*[^0-9]*'
      AND ltrim(xid, '0') <> ''
    THEN 'x:' || ltrim(xid, '0') ELSE webkey END
  FROM norm WHERE norm.id = items.id
);

CREATE TABLE item_posts (
  post_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, item_id)
);
CREATE INDEX item_posts_item_id ON item_posts(item_id);

CREATE TABLE item_redirects (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

-- Backfill the saved X post itself and every post recorded in its thread.
INSERT OR IGNORE INTO item_posts(post_id, item_id)
SELECT replace(canonical_url, 'https://x.com/i/status/', ''), id
FROM items
WHERE kind = 'x' AND canonical_url GLOB 'https://x.com/i/status/[0-9]*';

INSERT OR IGNORE INTO item_posts(post_id, item_id)
SELECT j.value, i.id
FROM items i,
  json_each(CASE WHEN json_valid(i.thread_post_ids) AND json_type(i.thread_post_ids) = 'array'
    THEN i.thread_post_ids ELSE '[]' END) j
WHERE i.kind = 'x' AND typeof(j.value) = 'text' AND j.value GLOB '[0-9]*';
