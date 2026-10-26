import { deleteList, LibraryError } from './library';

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
  const source = await db.prepare('SELECT id,name,(SELECT COUNT(*) FROM item_tags WHERE tag_id=tags.id) AS count FROM tags WHERE id=?')
    .bind(id).first<{ id: string; name: string; count: number }>();
  if (!source) throw new LibraryError('not_found', 404);
  const target = await db.prepare('SELECT id FROM tags WHERE name=?').bind(name).first<{ id: string }>();
  if (mergeOnly && !target) throw new LibraryError('target_not_found', 404);
  const merging = !!target && target.id !== id;
  if (!dryRun && source.name !== name) await db.batch([
    db.prepare('UPDATE items SET tags_manual=1 WHERE id IN (SELECT item_id FROM item_tags WHERE tag_id=?)').bind(id),
    // Resolve the destination inside the transaction, including a destination
    // created since preview. Shared assignments deduplicate via the PK.
    db.prepare('UPDATE tags SET name=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM tags WHERE name=?)').bind(name, id, name),
    db.prepare(`INSERT OR IGNORE INTO item_tags(item_id,tag_id) SELECT it.item_id,t.id FROM item_tags it JOIN tags t ON t.name=? WHERE it.tag_id=?`).bind(name, id),
    db.prepare('DELETE FROM tags WHERE id=? AND id<>(SELECT id FROM tags WHERE name=?)').bind(id, name),
  ]);
  return { dry_run: dryRun, affected_items: source.count, merging, source_tag_id: id, target_name: name };
}
