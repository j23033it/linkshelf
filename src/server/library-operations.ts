import { deleteList, LibraryError } from './library';
import { findTagByName, mergeTags, renameTagName } from './tags';

export async function metadataPage(db: D1Database, kind: 'tags' | 'lists', cursor: string | undefined, limit = 20) {
  let after = '';
  if (cursor !== undefined) {
    try {
      const value: unknown = JSON.parse(atob(cursor));
      if (typeof value !== 'string' || !value || value.length > 200) throw new Error();
      after = value;
    } catch { throw new LibraryError('invalid_cursor'); }
  }
  const sql = kind === 'tags'
    ? `SELECT t.id,t.name,(SELECT COUNT(*) FROM item_tags it WHERE it.tag_id=t.id) AS count FROM tags t WHERE t.id>? ORDER BY t.id LIMIT ?`
    : `SELECT l.id,l.name,l.icon,l.description,(SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) AS count FROM lists l WHERE l.id>? ORDER BY l.id LIMIT ?`;
  const rows = (await db.prepare(sql).bind(after, limit + 1).all()).results;
  const page = rows.slice(0, limit);
  return { [kind]: page, next_cursor: rows.length > limit ? btoa(JSON.stringify(page.at(-1)!.id)) : null };
}

export async function removeList(db: D1Database, id: string, dryRun: boolean) {
  const row = await db.prepare(`SELECT (SELECT COUNT(*) FROM list_items WHERE list_id=lists.id) AS count FROM lists WHERE id=?`)
    .bind(id).first<{ count: number }>();
  if (!row) throw new LibraryError('not_found', 404);
  if (!dryRun) await deleteList(db, id);
  return { dry_run: dryRun, affected_lists: 1, affected_items: row.count, items_deleted: false };
}

export async function removeListItems(db: D1Database, id: string, expectedCount: unknown) {
  if (typeof expectedCount !== 'number' || !Number.isSafeInteger(expectedCount) || expectedCount < 0) throw new LibraryError('invalid_request');
  // The confirmed count is checked inside the DELETE itself: SQLite materializes
  // the IN subquery (and its count) before deleting anything, so an item filed
  // into the list after confirmation (by AI, a merge or another client) makes the
  // whole statement delete nothing instead of deleting something unconfirmed.
  // One statement whatever the size; cascades clear other lists and tags.
  const result = await db.prepare(`DELETE FROM items WHERE id IN (SELECT item_id FROM list_items WHERE list_id=?1
    AND (SELECT COUNT(*) FROM list_items WHERE list_id=?1)=?2) RETURNING id`)
    .bind(id, expectedCount).all<{ id: string }>();
  const deleted_ids = result.results.map(item => item.id);
  // Nothing deleted: tell a missing list (404) from a changed count (409).
  if (!deleted_ids.length) {
    const row = await db.prepare(`SELECT (SELECT COUNT(*) FROM list_items WHERE list_id=lists.id) AS count FROM lists WHERE id=?`)
      .bind(id).first<{ count: number }>();
    if (!row) throw new LibraryError('not_found', 404);
    if (row.count !== expectedCount) throw new LibraryError('list_changed', 409);
  }
  return { deleted_ids, deleted_items: deleted_ids.length };
}

export async function removeItems(db: D1Database, itemIds: string[], dryRun: boolean) {
  const ids = [...new Set(itemIds)];
  const rows = (await db.prepare('SELECT id,title_summary,source_title,canonical_url FROM items WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids)).all<{ id: string; title_summary: string | null; source_title: string | null; canonical_url: string | null }>()).results;
  const found = new Set(rows.map(row => row.id)), missing = ids.filter(id => !found.has(id));
  if (dryRun) {
    const cut = (value: string | null, max: number) => typeof value === 'string' ? [...value].slice(0, max).join('') : null;
    return { dry_run: true, affected_items: rows.length, items: rows.map(row => ({ id: row.id,
      title: cut(row.title_summary ?? row.source_title, 500), url: cut(row.canonical_url, 2048) })), missing };
  }
  // D1 meta.changes includes cascade and trigger changes, so count returned item IDs instead.
  const result = await db.prepare('DELETE FROM items WHERE id IN (SELECT value FROM json_each(?)) RETURNING id')
    .bind(JSON.stringify([...found])).all<{ id: string }>();
  return { dry_run: false, deleted_items: result.results.length, missing };
}

export async function changeMembership(db: D1Database, id: string, itemIds: string[], remove: boolean, dryRun: boolean) {
  if (!await db.prepare('SELECT id FROM lists WHERE id=?').bind(id).first()) throw new LibraryError('not_found', 404);
  const ids = [...new Set(itemIds)], encoded = JSON.stringify(ids);
  const found = await db.prepare('SELECT COUNT(*) AS n FROM items WHERE id IN (SELECT value FROM json_each(?))').bind(encoded).first<{ n: number }>();
  if (found?.n !== ids.length) throw new LibraryError('item_not_found', 404);
  const existing = await db.prepare('SELECT COUNT(*) AS n FROM list_items WHERE list_id=? AND item_id IN (SELECT value FROM json_each(?))')
    .bind(id, encoded).first<{ n: number }>();
  const affected = remove ? existing!.n : ids.length - existing!.n;
  if (!dryRun) await db.batch([
    // Same manual-classification contract as the screen: an in-flight AI save
    // must not reintroduce a removed list or replace a manually added list.
    db.prepare('UPDATE items SET lists_manual=1 WHERE id IN (SELECT value FROM json_each(?))').bind(encoded),
    remove ? db.prepare('DELETE FROM list_items WHERE list_id=? AND item_id IN (SELECT value FROM json_each(?))').bind(id, encoded)
      : db.prepare(`INSERT INTO list_items(list_id,item_id,added_by,added_at) SELECT ?,value,'user',? FROM json_each(?)
          WHERE true ON CONFLICT(list_id,item_id) DO UPDATE SET added_by='user'`).bind(id, Date.now(), encoded),
  ]);
  return { dry_run: dryRun, affected_items: affected, items_deleted: false };
}

export async function renameTag(db: D1Database, id: string, name: string, dryRun: boolean, mergeOnly = false) {
  name = name.normalize('NFKC').trim();
  if (!name || [...name].length > 64) throw new LibraryError('invalid_tag');
  const source = await db.prepare(`SELECT id,name,name_key,
    (SELECT COUNT(*) FROM item_tags WHERE tag_id=tags.id) AS count FROM tags WHERE id=?`)
    .bind(id).first<{ id: string; name: string; name_key: string | null; count: number }>();
  if (!source) throw new LibraryError('not_found', 404);
  const target = await findTagByName(db, name);
  if (mergeOnly && (!target || target.id === id)) throw new LibraryError('target_not_found', 404);
  const merging = !!target && target.id !== id;
  if (!dryRun) {
    // A concurrent merge can invalidate the plan between the read and the
    // batch; report it instead of pretending the requested change happened.
    const applied = merging ? await mergeTags(db, source, target!) : await renameTagName(db, source, name);
    if (!applied) throw new LibraryError('tag_changed', 409);
  }
  return { dry_run: dryRun, affected_items: source.count, merging, source_tag_id: id,
    target_name: merging ? target!.name : name };
}
