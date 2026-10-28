import { dedupeKey } from '../shared/url';

export const SWEEP_KEY_LIMIT = 100;
export const SWEEP_GROUP_LIMIT = 10;

// An item with no dedupe_key or an unresolved duplicate must not be sent to AI:
// the duplicate would be billed separately, and a NULL key may hide one until
// Cron backfills it. Callers embed this predicate for a table alias.
export const AI_BLOCKED_BY_DEDUPE = (alias: string) => `(
  ${alias}.dedupe_key IS NULL
  OR EXISTS(SELECT 1 FROM items duplicate_item WHERE duplicate_item.id<>${alias}.id
    AND duplicate_item.dedupe_key IS NOT NULL AND duplicate_item.dedupe_key=${alias}.dedupe_key)
  OR EXISTS(SELECT 1 FROM item_posts duplicate_post
    JOIN item_posts shared_post ON shared_post.post_id=duplicate_post.post_id
    WHERE duplicate_post.item_id=${alias}.id AND shared_post.item_id<>${alias}.id)
)`;

export async function aiBlockedByDedupe(db: D1Database, id: string): Promise<boolean> {
  const row = await db.prepare(`SELECT ${AI_BLOCKED_BY_DEDUPE('items')} AS blocked FROM items WHERE id=?`)
    .bind(id).first<{ blocked: number }>();
  return !!row?.blocked;
}

export type DedupeCandidate = { id: string; status: string; created_at: number };
// 'done' first, then the oldest, then id order. Used both when choosing the
// existing item to return on save and when choosing the survivor to merge into.
export function pickKeeper<T extends DedupeCandidate>(rows: T[]): T {
  return [...rows].sort((a, b) => Number(b.status === 'done') - Number(a.status === 'done')
    || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}

export async function findDuplicate(db: D1Database, canonicalUrl: string, key: string, postId: string | null) {
  const rows = await db.prepare(`SELECT id,status,created_at FROM items
    WHERE canonical_url=? OR dedupe_key=?
    OR (? IS NOT NULL AND id IN (SELECT item_id FROM item_posts WHERE post_id=?))`)
    .bind(canonicalUrl, key, postId, postId).all<DedupeCandidate>();
  return rows.results.length ? pickKeeper(rows.results).id : null;
}

export async function redirectTarget(db: D1Database, id: string) {
  const row = await db.prepare('SELECT target_id FROM item_redirects WHERE id=?').bind(id).first<{ target_id: string }>();
  return row?.target_id ?? null;
}

type MergeRow = DedupeCandidate & {
  canonical_url: string; favorited_at: number | null; read_at: number | null;
  tags_manual: number; lists_manual: number; ai_claim_id: string | null; fetch_status: string; error: string | null;
};

// Merge every given item into one survivor. Every statement is guarded by the
// same group condition, so a claim or fetch started after the initial SELECT
// makes the whole batch a no-op and the merge finishes on the next sweep.
// A still-staged import is never merged: later import files may add lists or
// tags to it. Inherited values are read from current rows inside the
// transaction, so edits made between the SELECT and the batch are not
// overwritten by stale values.
export async function mergeItems(db: D1Database, ids: string[]): Promise<{ kept: string; merged: number } | null> {
  const unique = [...new Set(ids)];
  if (unique.length < 2) return null;
  const groupIds = JSON.stringify(unique);
  const rows = (await db.prepare(`SELECT id,status,created_at,canonical_url,favorited_at,read_at,tags_manual,
    ai_claim_id,fetch_status,error,lists_manual FROM items WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(groupIds).all<MergeRow>()).results;
  if (rows.length < 2) return null;
  if (rows.some(row => row.ai_claim_id !== null || row.fetch_status === 'fetching'
    || row.error === 'karakeep_import_staged')) return null;
  const keeper = pickKeeper(rows), losers = rows.filter(row => row.id !== keeper.id);
  const loserIds = JSON.stringify(losers.map(row => row.id));
  const doneCount = rows.filter(row => row.status === 'done').length;
  const group = '(SELECT value FROM json_each(?))';
  // The survivor was chosen from the snapshot above. If its status or the
  // group's done count changed before the batch (for example requestResummary
  // made the survivor pending), a different item may now deserve to survive.
  const eligible = `((SELECT COUNT(*)=${unique.length}
      AND SUM(ai_claim_id IS NOT NULL OR fetch_status='fetching'
        OR COALESCE(error,'')='karakeep_import_staged')=0
      AND SUM(status='done')=${doneCount}
    FROM items WHERE id IN ${group})
    AND (SELECT status FROM items WHERE id=?)=?)`;
  const now = Date.now();
  const results = await db.batch([
    db.prepare(`UPDATE items SET
      created_at=(SELECT MIN(created_at) FROM items WHERE id IN ${group}),
      favorited_at=COALESCE((SELECT favorited_at FROM items WHERE id=?),
        (SELECT MIN(favorited_at) FROM items WHERE id IN ${group})),
      read_at=CASE WHEN EXISTS(SELECT 1 FROM items WHERE id IN ${group} AND read_at IS NULL)
        THEN NULL ELSE (SELECT read_at FROM items WHERE id=?) END,
      tags_manual=(SELECT MAX(tags_manual) FROM items WHERE id IN ${group}),
      lists_manual=(SELECT MAX(lists_manual) FROM items WHERE id IN ${group}),
      dedupe_key=?
      WHERE id=? AND ${eligible}`)
      .bind(groupIds, keeper.id, groupIds, groupIds, keeper.id, groupIds, groupIds,
        dedupeKey(keeper.canonical_url), keeper.id, groupIds, keeper.id, keeper.status),
    db.prepare(`INSERT OR IGNORE INTO item_tags(item_id,tag_id)
      SELECT ?,it.tag_id FROM item_tags it JOIN items i ON i.id=it.item_id
      WHERE it.item_id IN ${group} AND i.tags_manual=1 AND ${eligible}`)
      .bind(keeper.id, loserIds, groupIds, keeper.id, keeper.status),
    // A manual list membership wins over an AI one for the same list.
    db.prepare(`INSERT INTO list_items(list_id,item_id,added_by,added_at)
      SELECT list_id,?,'user',added_at FROM list_items
      WHERE item_id IN ${group} AND added_by='user' AND ${eligible}
      ON CONFLICT(list_id,item_id) DO UPDATE SET added_by='user'`)
      .bind(keeper.id, loserIds, groupIds, keeper.id, keeper.status),
    db.prepare(`INSERT OR IGNORE INTO item_posts(post_id,item_id)
      SELECT post_id,? FROM item_posts WHERE item_id IN ${group} AND ${eligible}`)
      .bind(keeper.id, loserIds, groupIds, keeper.id, keeper.status),
    db.prepare(`UPDATE item_redirects SET target_id=? WHERE target_id IN ${group} AND ${eligible}`)
      .bind(keeper.id, loserIds, groupIds, keeper.id, keeper.status),
    db.prepare(`INSERT OR REPLACE INTO item_redirects(id,target_id,created_at)
      SELECT value,?,? FROM json_each(?) WHERE ${eligible}`)
      .bind(keeper.id, now, loserIds, groupIds, keeper.id, keeper.status),
    db.prepare(`DELETE FROM items WHERE id IN ${group} AND ai_claim_id IS NULL AND fetch_status!='fetching' AND ${eligible}
      RETURNING id`).bind(loserIds, groupIds, keeper.id, keeper.status),
  ]);
  const merged = results[results.length - 1]?.results.length ?? 0;
  return merged ? { kept: keeper.id, merged } : null;
}

// Cron-only: fill JS-computed keys for at most 100 rows, then merge at most 10
// duplicate groups. Repeating converges; no AI or external requests are made.
export async function dedupeSweep(db: D1Database): Promise<{ backfilled: number; merged: number }> {
  const missing = await db.prepare('SELECT id,canonical_url FROM items WHERE dedupe_key IS NULL ORDER BY rowid LIMIT ?')
    .bind(SWEEP_KEY_LIMIT).all<{ id: string; canonical_url: string }>();
  if (missing.results.length) {
    await db.batch(missing.results.map(row => db.prepare('UPDATE items SET dedupe_key=? WHERE id=? AND dedupe_key IS NULL')
      .bind(dedupeKey(row.canonical_url), row.id)));
  }
  const keyGroups = await db.prepare(`SELECT json_group_array(id) AS ids FROM items
    WHERE dedupe_key IS NOT NULL GROUP BY dedupe_key HAVING COUNT(*)>1
    ORDER BY MIN(created_at),dedupe_key LIMIT ?`).bind(SWEEP_GROUP_LIMIT).all<{ ids: string }>();
  const remaining = SWEEP_GROUP_LIMIT - keyGroups.results.length;
  const postGroups = remaining > 0 ? await db.prepare(`SELECT json_group_array(item_id) AS ids FROM item_posts
    GROUP BY post_id HAVING COUNT(DISTINCT item_id)>1 ORDER BY post_id LIMIT ?`).bind(remaining).all<{ ids: string }>()
    : { results: [] as { ids: string }[] };
  let merged = 0;
  for (const group of [...keyGroups.results, ...postGroups.results]) {
    if (await mergeItems(db, JSON.parse(group.ids) as string[])) merged++;
  }
  return { backfilled: missing.results.length, merged };
}
