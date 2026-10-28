// Pure duplicate-item merge plan shared by the Worker sweep and the one-time
// cleanup script. Statements use positional "?" placeholders so the Worker can
// bind them and the script can inline literals from the same source. This
// module intentionally has no imports so Node can run it with type stripping.
export type MergeCandidate = { id: string; status: string; created_at: number };
export type MergeItemRow = MergeCandidate & {
  canonical_url: string; favorited_at: number | null; read_at: number | null;
  tags_manual: number; lists_manual: number; ai_claim_id: string | null; fetch_status: string; error: string | null;
};
export type SqlStatement = { sql: string; binds: (string | number | null)[] };

// Components larger than this are not merged in one statement batch: the id
// lists are inlined several times, and D1 caps a SQL statement at 100 KB.
export const MAX_MERGE_COMPONENT = 50;

// 'done' first, then the oldest, then id order. Used both when choosing the
// existing item to return on save and when choosing the survivor to merge into.
export function pickKeeper<T extends MergeCandidate>(rows: T[]): T {
  return [...rows].sort((a, b) => Number(b.status === 'done') - Number(a.status === 'done')
    || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}

// Union every relation (same dedupe_key, shared post_id, ...) into connected
// components. Without this, {A,B} plus {B,C} would merge B into A and then
// silently skip C because the second group lost a member. Components are
// returned in first-seen order with their members in first-seen order.
export function mergeGroupIds(groups: string[][]): string[][] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(id) !== root) {
      const next = parent.get(id)!;
      parent.set(id, root);
      id = next;
    }
    return root;
  };
  for (const group of groups) {
    let first: string | null = null;
    const seen = new Set<string>();
    for (const id of group) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!parent.has(id)) parent.set(id, id);
      if (first === null) { first = id; continue; }
      const a = find(first), b = find(id);
      if (a !== b) parent.set(b, a);
    }
  }
  const byRoot = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const root = find(id), members = byRoot.get(root);
    // Append in place: copying the array per member made large unions quadratic.
    if (members) members.push(id); else byRoot.set(root, [id]);
  }
  return [...byRoot.values()].filter(ids => ids.length > 1);
}

// A claimed AI call, an in-flight fetch, or a staged import must never be
// merged. Cron's dedupeSweep retries these later; the cleanup script reports
// and skips them.
export function mergeBlocked(row: MergeItemRow): boolean {
  return row.ai_claim_id !== null || row.fetch_status === 'fetching' || row.error === 'karakeep_import_staged';
}

// Merge every given item into one survivor. Every statement is guarded by the
// same group condition, so a claim or fetch started after the initial SELECT
// makes the whole batch a no-op. Inherited values are read from current rows
// inside the transaction, so edits made between the SELECT and the batch are
// not overwritten by stale values.
export function buildMergeStatements(ids: string[], rows: MergeItemRow[], keeper: MergeItemRow,
  dedupe_key: string, now: number): SqlStatement[] {
  const unique = [...new Set(ids)];
  const groupIds = JSON.stringify(unique);
  const losers = rows.filter(row => row.id !== keeper.id);
  const loserIds = JSON.stringify(losers.map(row => row.id));
  const doneCount = rows.filter(row => row.status === 'done').length;
  const group = '(SELECT value FROM json_each(?))';
  // The survivor was chosen from a snapshot. If its status or the group's done
  // count changed before the batch, a different item may now deserve to survive.
  const eligible = `((SELECT COUNT(*)=${unique.length}
      AND SUM(ai_claim_id IS NOT NULL OR fetch_status='fetching'
        OR COALESCE(error,'')='karakeep_import_staged')=0
      AND SUM(status='done')=${doneCount}
    FROM items WHERE id IN ${group})
    AND (SELECT status FROM items WHERE id=?)=?)`;
  // Duplicate rows all spent calls on the same content: sum them so a merge
  // cannot grant fresh per-content capacity.
  return [
    {
      sql: `UPDATE items SET
        created_at=(SELECT MIN(created_at) FROM items WHERE id IN ${group}),
        favorited_at=COALESCE((SELECT favorited_at FROM items WHERE id=?),
          (SELECT MIN(favorited_at) FROM items WHERE id IN ${group})),
        read_at=CASE WHEN EXISTS(SELECT 1 FROM items WHERE id IN ${group} AND read_at IS NULL)
          THEN NULL ELSE (SELECT read_at FROM items WHERE id=?) END,
        tags_manual=(SELECT MAX(tags_manual) FROM items WHERE id IN ${group}),
        lists_manual=(SELECT MAX(lists_manual) FROM items WHERE id IN ${group}),
        quote_judged=(SELECT MAX(quote_judged) FROM items WHERE id IN ${group}),
        retry_count=(SELECT MAX(retry_count) FROM items WHERE id IN ${group}),
        ai_call_count=CASE WHEN status!='done' THEN (SELECT SUM(ai_call_count) FROM items WHERE id IN ${group}) ELSE ai_call_count END,
        ai_retryable=CASE WHEN status!='done' THEN (SELECT MIN(ai_retryable) FROM items WHERE id IN ${group}) ELSE ai_retryable END,
        ai_runs=CASE WHEN status!='done' THEN (SELECT MAX(ai_runs) FROM items WHERE id IN ${group}) ELSE ai_runs END,
        dedupe_key=?
        WHERE id=? AND ${eligible}`,
      binds: [groupIds, keeper.id, groupIds, groupIds, keeper.id, groupIds, groupIds, groupIds, groupIds, groupIds, groupIds, groupIds,
        dedupe_key, keeper.id, groupIds, keeper.id, keeper.status],
    },
    {
      // Evaluate each dependency in the graph after losers are repointed. Reject
      // cycles, missing targets and chains too long to verify (fail closed).
      sql: `WITH RECURSIVE candidates(owner,target) AS (
        SELECT id,quote_target_id FROM items WHERE id IN ${group} AND quote_target_id IS NOT NULL
      ), walk(owner,id,path,depth,cycle) AS (
        SELECT owner,target,json_array(target),0,0 FROM candidates
        UNION ALL
        SELECT w.owner, CASE WHEN n.quote_target_id IN ${group} THEN ? ELSE n.quote_target_id END,
          json_insert(w.path,'$[#]',CASE WHEN n.quote_target_id IN ${group} THEN ? ELSE n.quote_target_id END),
          w.depth+1, EXISTS(SELECT 1 FROM json_each(w.path) WHERE value=CASE WHEN n.quote_target_id IN ${group} THEN ? ELSE n.quote_target_id END)
        FROM walk w JOIN items n ON n.id=w.id
        WHERE w.cycle=0 AND w.depth<10 AND n.quote_pending=1 AND n.quote_target_id IS NOT NULL
      ), chosen AS (
        SELECT c.target FROM candidates c WHERE c.target NOT IN ${group}
          AND NOT EXISTS(SELECT 1 FROM walk w LEFT JOIN items n ON n.id=w.id
            WHERE w.owner=c.owner AND (w.id=? OR w.cycle=1 OR n.id IS NULL
              OR (w.depth=10 AND n.quote_pending=1 AND n.quote_target_id IS NOT NULL)))
        ORDER BY (c.owner=?) DESC,c.owner LIMIT 1
      ) UPDATE items SET quote_target_id=(SELECT target FROM chosen),
        quote_pending=CASE WHEN EXISTS(SELECT 1 FROM chosen) THEN 1 ELSE 0 END
        WHERE id=? AND status!='done' AND quote_judged=1 AND ${eligible}`,
      binds: [groupIds, loserIds, keeper.id, loserIds, keeper.id, loserIds, keeper.id,
        groupIds, keeper.id, keeper.id, keeper.id, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `INSERT OR IGNORE INTO item_tags(item_id,tag_id)
        SELECT ?,it.tag_id FROM item_tags it JOIN items i ON i.id=it.item_id
        WHERE it.item_id IN ${group} AND i.tags_manual=1 AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `INSERT INTO list_items(list_id,item_id,added_by,added_at)
        SELECT list_id,?,'user',added_at FROM list_items
        WHERE item_id IN ${group} AND added_by='user' AND ${eligible}
        ON CONFLICT(list_id,item_id) DO UPDATE SET added_by='user'`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `INSERT OR IGNORE INTO item_posts(post_id,item_id)
        SELECT post_id,? FROM item_posts WHERE item_id IN ${group} AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `INSERT OR IGNORE INTO item_refs(ref_key,item_id)
        SELECT ref_key,? FROM item_refs WHERE item_id IN ${group} AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `INSERT OR IGNORE INTO item_keys(dedupe_key,item_id)
        SELECT dedupe_key,? FROM items WHERE id IN ${group} AND dedupe_key IS NOT NULL AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `UPDATE item_addenda SET item_id=? WHERE item_id IN ${group} AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `UPDATE item_keys SET item_id=? WHERE item_id IN ${group} AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      // Repoint first, preserving a judged keeper's self-reference so it stays blocked.
      sql: `UPDATE items SET quote_pending=CASE WHEN id=? AND quote_judged=0 THEN 0 ELSE quote_pending END,
        quote_target_id=CASE WHEN id=? AND quote_judged=0 THEN NULL ELSE ? END
        WHERE quote_target_id IN ${group} AND ${eligible}`,
      binds: [keeper.id, keeper.id, keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      // Only an unclaimed, never-judged member of the newly formed cycle can
      // become a normal item. An all-judged cycle is handled by the sweep.
      sql: `WITH RECURSIVE chain(id,depth) AS (
        SELECT ?,0 UNION ALL SELECT n.quote_target_id,depth+1
        FROM chain JOIN items n ON n.id=chain.id
        WHERE n.quote_pending=1 AND n.quote_target_id IS NOT NULL AND depth<10
      ), victim AS MATERIALIZED (
        SELECT MIN(i.id) AS id FROM chain JOIN items i ON i.id=chain.id
        WHERE i.quote_judged=0 AND i.ai_claim_id IS NULL AND i.status IN ('pending','failed')
          AND i.processed_at IS NULL AND i.id NOT IN ${group}
          AND EXISTS(SELECT 1 FROM chain WHERE depth>0 AND id=?)
      ) UPDATE items SET quote_pending=0,quote_target_id=NULL
        WHERE id=(SELECT id FROM victim) AND ${eligible}`,
      binds: [keeper.id, loserIds, keeper.id, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `UPDATE item_redirects SET target_id=? WHERE target_id IN ${group} AND ${eligible}`,
      binds: [keeper.id, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `INSERT OR REPLACE INTO item_redirects(id,target_id,created_at)
        SELECT value,?,? FROM json_each(?) WHERE ${eligible}`,
      binds: [keeper.id, now, loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      sql: `DELETE FROM items WHERE id IN ${group} AND ai_claim_id IS NULL AND fetch_status!='fetching' AND ${eligible}`,
      binds: [loserIds, groupIds, keeper.id, keeper.status],
    },
    {
      // No verified dependency means judgment cannot safely be retried or summarized.
      sql: `UPDATE items SET status='failed',error='addendum_failed',ai_retryable=0
        WHERE id=? AND status!='done' AND quote_judged=1 AND quote_target_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM items WHERE id IN ${group})
          AND (SELECT COUNT(*) FROM item_redirects WHERE id IN ${group} AND target_id=? AND created_at=?)=${losers.length}`,
      binds: [keeper.id, loserIds, loserIds, keeper.id, now],
    },
    {
      // The redirect timestamp and missing losers prove this batch completed its
      // guarded merge before changing statuses outside the merge group.
      sql: `WITH RECURSIVE chain(id,depth) AS (
        SELECT ?,0 UNION ALL SELECT n.quote_target_id,depth+1
        FROM chain JOIN items n ON n.id=chain.id
        WHERE n.quote_pending=1 AND n.quote_target_id IS NOT NULL AND depth<10
      ), cycle AS MATERIALIZED (SELECT DISTINCT id FROM chain WHERE depth<10)
      UPDATE items SET status='failed',error='quote_cycle',ai_retryable=0
      WHERE id IN (SELECT id FROM cycle)
        AND EXISTS(SELECT 1 FROM chain WHERE depth>0 AND id=?)
        AND NOT EXISTS(SELECT 1 FROM cycle JOIN items i ON i.id=cycle.id
          WHERE i.quote_judged=0 OR i.ai_claim_id IS NOT NULL OR i.status NOT IN ('pending','failed'))
        AND NOT EXISTS(SELECT 1 FROM items WHERE id IN ${group})
        AND (SELECT COUNT(*) FROM item_redirects WHERE id IN ${group} AND target_id=? AND created_at=?)=${losers.length}`,
      binds: [keeper.id, keeper.id, loserIds, loserIds, keeper.id, now],
    },
  ];
}
