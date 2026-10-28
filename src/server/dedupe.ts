import { dedupeKey } from '../shared/url';
import { buildMergeStatements, MAX_MERGE_COMPONENT, mergeBlocked, mergeGroupIds, pickKeeper, type MergeItemRow } from '../shared/merge';

export { pickKeeper } from '../shared/merge';

export const SWEEP_KEY_LIMIT = 100;
export const SWEEP_GROUP_LIMIT = 10;

// An item with no dedupe_key or an unresolved duplicate must not be sent to AI:
// the duplicate would be billed separately, and a NULL key may hide one until
// Cron backfills it. Callers embed this predicate for a table alias.
export const AI_BLOCKED_BY_DEDUPE = (alias: string) => `(
  (${alias}.quote_judged=1 AND (${alias}.quote_pending=0 OR ${alias}.quote_target_id IS NULL)) OR (${alias}.quote_pending=1 AND NOT EXISTS(SELECT 1 FROM items quote_target WHERE quote_target.id=${alias}.quote_target_id AND quote_target.status='done')) OR ${alias}.dedupe_key IS NULL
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

export async function findDuplicate(db: D1Database, canonicalUrl: string, key: string, postId: string | null) {
  const absorbed = await db.prepare('SELECT item_id FROM item_keys WHERE dedupe_key=?').bind(key).first<{ item_id: string }>();
  if (absorbed) return absorbed.item_id;
  const rows = await db.prepare(`SELECT id,status,created_at FROM items
    WHERE canonical_url=? OR dedupe_key=?
    OR id IN (SELECT item_id FROM item_keys WHERE dedupe_key=?)
    OR id IN (SELECT item_id FROM item_refs WHERE ref_key=?)
    OR (? IS NOT NULL AND id IN (SELECT item_id FROM item_posts WHERE post_id=?))`)
    .bind(canonicalUrl, key, key, key, postId, postId).all<DedupeCandidate>();
  return rows.results.length ? pickKeeper(rows.results).id : null;
}

export async function redirectTarget(db: D1Database, id: string) {
  const row = await db.prepare('SELECT target_id FROM item_redirects WHERE id=?').bind(id).first<{ target_id: string }>();
  return row?.target_id ?? null;
}

// Merge every given item into one survivor. The statements are guarded by the
// same group condition, so a claim or fetch started after the initial SELECT
// makes the whole batch a no-op and the merge finishes on the next sweep.
// A still-staged import is never merged: later import files may add lists or
// tags to it. The same statement builder is used by the one-time cleanup script.
export async function mergeItems(db: D1Database, ids: string[]): Promise<{ kept: string; merged: number } | null> {
  const unique = [...new Set(ids)];
  if (unique.length < 2 || unique.length > MAX_MERGE_COMPONENT) return null;
  const rows = (await db.prepare(`SELECT id,status,created_at,canonical_url,favorited_at,read_at,tags_manual,
    ai_claim_id,fetch_status,error,lists_manual FROM items WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(unique)).all<MergeItemRow>()).results;
  if (rows.length < 2 || rows.some(mergeBlocked)) return null;
  const keeper = pickKeeper(rows);
  const statements = buildMergeStatements(unique, rows, keeper, dedupeKey(keeper.canonical_url), Date.now());
  const results = await db.batch(statements.map(statement => db.prepare(statement.sql).bind(...statement.binds)));
  // D1 changes includes cascading deletes; the guarded batch deletes the whole group.
  const deleted = statements.findIndex(statement => statement.sql.startsWith('DELETE FROM items'));
  const merged = results[deleted]?.meta.changes ? unique.length - 1 : 0;
  return merged ? { kept: keeper.id, merged } : null;
}

// Cron-only: fill JS-computed keys for at most 100 rows, then merge at most 10
// duplicate groups. Repeating converges; no AI or external requests are made.
export async function dedupeSweep(db: D1Database): Promise<{ backfilled: number; merged: number }> {
  // Inspect each short cycle from every member. A cycle with an active claim
  // is left alone; otherwise dissolve one unjudged edge or fail it closed.
  const cycles = await db.prepare(`WITH RECURSIVE chain(origin,id,depth,path) AS (
    SELECT id,id,0,','||id||',' FROM items WHERE quote_pending=1 AND quote_target_id IS NOT NULL
    UNION ALL
    SELECT chain.origin,n.quote_target_id,chain.depth+1,chain.path||n.quote_target_id||','
      FROM chain JOIN items n ON n.id=chain.id
      WHERE chain.depth<10 AND n.quote_pending=1 AND n.quote_target_id IS NOT NULL
        AND (n.quote_target_id=chain.origin OR instr(chain.path,','||n.quote_target_id||',')=0)
  ), members AS MATERIALIZED (
    SELECT origin FROM chain WHERE depth>0 AND id=origin
  ), choices AS MATERIALIZED (
    SELECT c.origin, MIN(CASE WHEN i.quote_judged=0 AND i.ai_claim_id IS NULL AND i.status IN ('pending','failed') AND i.processed_at IS NULL THEN i.id END) AS victim,
      MAX(i.ai_claim_id IS NOT NULL OR i.status NOT IN ('pending','failed')) AS busy
    FROM chain c JOIN members m ON m.origin=c.origin JOIN items i ON i.id=c.id
    WHERE c.depth<10 GROUP BY c.origin
  ), actions AS MATERIALIZED (
    SELECT origin,victim,busy FROM choices ORDER BY origin LIMIT 100
  )
  UPDATE items SET
    quote_target_id=CASE WHEN id IN (SELECT victim FROM actions WHERE busy=0) THEN NULL ELSE quote_target_id END,
    quote_pending=CASE WHEN id IN (SELECT victim FROM actions WHERE busy=0) THEN 0 ELSE quote_pending END,
    status=CASE WHEN id IN (SELECT origin FROM actions WHERE busy=0 AND victim IS NULL) THEN 'failed' ELSE status END,
    error=CASE WHEN id IN (SELECT origin FROM actions WHERE busy=0 AND victim IS NULL) THEN 'quote_cycle' ELSE error END,
    ai_retryable=CASE WHEN id IN (SELECT origin FROM actions WHERE busy=0 AND victim IS NULL) THEN 0 ELSE ai_retryable END
  WHERE id IN (SELECT victim FROM actions WHERE busy=0 UNION SELECT origin FROM actions WHERE busy=0 AND victim IS NULL)`).run();
  if (cycles.meta.changes) console.warn(`dedupe_sweep_quote_cycles: ${cycles.meta.changes}`);
  const missing = await db.prepare('SELECT id,canonical_url FROM items WHERE dedupe_key IS NULL ORDER BY rowid LIMIT ?')
    .bind(SWEEP_KEY_LIMIT).all<{ id: string; canonical_url: string }>();
  if (missing.results.length) {
    await db.batch(missing.results.map(row => db.prepare('UPDATE items SET dedupe_key=? WHERE id=? AND dedupe_key IS NULL')
      .bind(dedupeKey(row.canonical_url), row.id)));
  }
  // A truncated relation set can hide a connection to another component. Fail
  // closed for the entire sweep when the safety limit is reached.
  const relationLimit = 2000;
  const relations = await db.prepare(`SELECT ids FROM (
    SELECT json_group_array(id) AS ids, MIN(created_at) AS oldest, 'k' AS kind, dedupe_key AS relation
      FROM items WHERE dedupe_key IS NOT NULL GROUP BY dedupe_key HAVING COUNT(*)>1
    UNION ALL
    SELECT json_group_array(p.item_id) AS ids, MIN(i.created_at) AS oldest, 'p' AS kind, p.post_id AS relation
      FROM item_posts p JOIN items i ON i.id=p.item_id GROUP BY p.post_id HAVING COUNT(DISTINCT p.item_id)>1
    ) ORDER BY oldest,kind,relation LIMIT ?`).bind(relationLimit).all<{ ids: string }>();
  if (relations.results.length >= relationLimit) {
    console.warn(`dedupe_sweep_relation_limit: ${relations.results.length}`);
    return { backfilled: missing.results.length, merged: 0 };
  }
  // The same union-find helper is used by the cleanup planner.
  const components = mergeGroupIds(relations.results.map(group => JSON.parse(group.ids) as string[]));
  const oversized = components.filter(ids => ids.length > MAX_MERGE_COMPONENT).length;
  if (oversized) console.warn(`dedupe_sweep_too_large: ${oversized}`);
  let merged = 0;
  for (const ids of components.filter(ids => ids.length <= MAX_MERGE_COMPONENT).slice(0, SWEEP_GROUP_LIMIT)) {
    if (await mergeItems(db, ids)) merged++;
  }
  return { backfilled: missing.results.length, merged };
}
