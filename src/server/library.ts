import { Hono } from 'hono';
import type { AppEnv } from './types';
import { insertItemTagsSql, insertTagsSql, tagIntents } from './tags';
import { applyTagSuggestions, suggestTags } from './tag-suggestions';
import { removeListItems } from './library-operations';

export const libraryRoutes = new Hono<AppEnv>();
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number, empty = false): v is string => typeof v === 'string' && (empty || !!v.trim()) && [...v].length <= max;
export const itemFields = `i.id,i.url,i.canonical_url,i.kind,i.source_title,i.author,i.site_name,i.content_text,
  i.quoted_content,i.linked_content,i.thread_post_ids,i.thread_partial,i.image_urls,i.title_summary,i.detail_summary,i.status,i.error,
  i.source,i.created_at,i.processed_at,i.published_at,i.fetch_status,i.fetch_error,i.tags_manual,i.lists_manual,
  i.read_at,i.archived_at,i.favorited_at`;
const tagsSql = `(SELECT json_group_array(json_object('id',t.id,'name',t.name)) FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id=i.id)`;
const listsSql = `(SELECT json_group_array(json_object('id',l.id,'name',l.name,'icon',l.icon,'added_by',li.added_by)) FROM list_items li JOIN lists l ON l.id=li.list_id WHERE li.item_id=i.id)`;
export function decodeItem(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, thread_partial: !!row.thread_partial, tags_manual: !!row.tags_manual, lists_manual: !!row.lists_manual,
    ...Object.fromEntries(['quoted_content', 'linked_content', 'thread_post_ids', 'image_urls', 'tags', 'lists'].map(key => [key, JSON.parse(String(row[key] ?? '[]'))])),
    detail_summary: row.detail_summary ? JSON.parse(String(row.detail_summary)) : null };
}
export async function detail(db: D1Database, id: string, bodyLimit?: number): Promise<Record<string, unknown> | null> {
  // MCP can request a bounded body without loading quotes or the full text.
  const fields = bodyLimit === undefined ? itemFields : itemFields
    .replace('i.content_text', 'substr(i.content_text,1,?) AS content_text,length(i.content_text) AS body_length')
    .replace('i.quoted_content', 'NULL AS quoted_content');
  const row = await db.prepare(`SELECT ${fields},${tagsSql} AS tags,${listsSql} AS lists FROM items i WHERE i.id=?`)
    .bind(...(bodyLimit === undefined ? [id] : [bodyLimit, id])).first();
  if (!row) return null;
  const addenda = (await db.prepare(`SELECT id,text,source_url,author,created_at,read_at FROM item_addenda
    WHERE item_id=? ORDER BY created_at,id`).bind(id).all()).results;
  const first = addenda[0], last = addenda.at(-1);
  const addenda_watermark = first && last ? { from: [first.created_at, first.id], to: [last.created_at, last.id], ids: addenda.map(a => a.id) } : null;
  const decoded = decodeItem(row);
  decoded.linked_content = (decoded.linked_content as Record<string, unknown>[]).map(({ url, title, site }) => ({ url, title, site }));
  return { ...decoded, addenda_watermark, addenda: addenda.map(({ read_at, ...entry }) => ({ ...entry, unread: read_at === null })) };
}

// Every whitespace-delimited term must occur in at least one searchable field.
// Quoted FTS phrases make operators, quotes and punctuation literal. Short terms
// use escaped LIKE because trigram MATCH cannot find fewer than 3 code points.
function searchConditions(query: string, values: (string | number)[]) {
  return query.trim().split(/\s+/u).filter(Boolean).map(term => {
    if ([...term].length >= 3 && !term.includes('\0')) {
      values.push(`"${term.replaceAll('"', '""')}"`, `"${term.replaceAll('"', '""')}"`);
      return '(i.rowid IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?) OR i.id IN (SELECT a.item_id FROM item_addenda a JOIN addenda_fts f ON f.rowid=a.rowid WHERE addenda_fts MATCH ?))';
    }
    const pattern = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    const fields = ['title_summary', 'detail_summary', 'source_title', 'content_text', 'quoted_content'];
    values.push(...fields.map(() => pattern), pattern);
    return `(${fields.map(field => `i.${field} LIKE ? ESCAPE '\\'`).join(' OR ')} OR EXISTS(SELECT 1 FROM item_addenda a WHERE a.item_id=i.id AND a.text LIKE ? ESCAPE '\\'))`;
  });
}
export class LibraryError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 = 400) { super(message); }
}
const cardColumns = `i.id,i.kind,i.title_summary,i.detail_summary,i.thumbnail_url,i.image_urls,
    COALESCE(NULLIF(i.source_title,''),substr(i.content_text,1,160),i.url) AS source_title,
    i.author,i.canonical_url,i.created_at,i.status,i.error,i.fetch_status,i.fetch_error,i.read_at,i.archived_at,i.favorited_at,EXISTS(SELECT 1 FROM item_addenda a WHERE a.item_id=i.id AND a.read_at IS NULL) AS has_unread_addenda,${tagsSql} AS tags`;
function toCard(row: Record<string, unknown>) {
  const { read_at, archived_at, favorited_at, detail_summary, thumbnail_url, image_urls, ...card } = row;
  let hook: string | null = null, thumbnail: string | null = null;
  try {
    const summary = JSON.parse(String(detail_summary));
    const value = typeof summary?.hook === 'string' && summary.hook.trim() ? summary.hook : summary?.points?.[0];
    if (typeof value === 'string' && value.trim()) hook = value;
  } catch { /* Old or malformed summaries do not break the list. */ }
  try {
    const raw = row.kind === 'web' ? thumbnail_url : row.kind === 'x' ? JSON.parse(String(image_urls))?.[0] : null;
    if (typeof raw === 'string' && (row.kind !== 'web' || raw.length <= 2048)) { const url = new URL(raw); if (url.protocol === 'https:') thumbnail = url.href; }
  } catch { /* Ignore invalid image URLs. */ }
  return { ...card, hook, thumbnail, archived: archived_at !== null, read: read_at !== null, favorite: favorited_at !== null, has_unread_addenda: !!row.has_unread_addenda, tags: JSON.parse(String(row.tags)) };
}

export async function relatedItems(db: D1Database, id: string) {
  // Materialize each tag's weight once, before joining it to all matching items.
  const rows = await db.prepare(`WITH weights AS MATERIALIZED (
    SELECT tag_id, ln(CAST((SELECT count(*) FROM items) AS REAL) /
      (SELECT count(*) FROM item_tags t WHERE t.tag_id=source.tag_id)) AS weight
    FROM item_tags source WHERE item_id=?1
  ), best AS MATERIALIZED (
    SELECT i.id, round(sum(w.weight),6) AS score FROM weights w
    JOIN item_tags t ON t.tag_id=w.tag_id JOIN items i ON i.id=t.item_id
    WHERE i.id<>?1 GROUP BY i.id HAVING score>=round(ln(10),6)
    ORDER BY score DESC,i.created_at DESC,i.id DESC LIMIT 3
  ) SELECT ${cardColumns} FROM best JOIN items i ON i.id=best.id
    ORDER BY best.score DESC,i.created_at DESC,i.id DESC`).bind(id).all();
  return { items: rows.results.map(toCard) };
}

const dayMs = 86_400_000;
export async function resurface(db: D1Database, now = Date.now()) {
  const jst = now + 9 * 3_600_000;
  const day = new Date(jst).toISOString().slice(0, 10);
  const pivot = (Math.imul(Math.floor(jst / dayMs), 2654435769) >>> 0).toString(16).padStart(8, '0');
  const row = await db.prepare(`SELECT ${cardColumns} FROM items i WHERE i.id=(
    SELECT id FROM items WHERE status='done' AND archived_at IS NULL AND ((read_at IS NULL AND created_at<=?) OR read_at<=?)
    ORDER BY (read_at IS NOT NULL),(id<?),id LIMIT 1
  )`).bind(now - 14 * dayMs, now - 30 * dayMs, pivot).first();
  return { day, item: row ? toCard(row) : null };
}
libraryRoutes.get('/items/:id/related', async c => c.json(await relatedItems(c.env.DB, c.req.param('id'))));
libraryRoutes.get('/resurface', async c => c.json(await resurface(c.env.DB)));

export async function listItems(db: D1Database, options: { includeArchived?: boolean; q?: string; tag?: string; list?: string; status?: string; filter?: string; order?: string; cursor?: string; limit?: number } = {}) {
  const { q = '', tag, list, status, filter, order = 'newest', cursor, limit = 20 } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new LibraryError('invalid_limit');
  if (q.length > 300 || q.includes('\0') || q.trim().split(/\s+/u).length > 12) throw new LibraryError('invalid_search');
  if (status !== undefined && status !== 'failed') throw new LibraryError('invalid_status');
  if (order !== 'newest' && order !== 'oldest') throw new LibraryError('invalid_order');
  const oldest = order === 'oldest';
  const direction = oldest ? 'ASC' : 'DESC';
  if (filter !== undefined && filter !== 'unread' && filter !== 'favorites') throw new LibraryError('invalid_filter');
  const values: (string | number)[] = [], where = searchConditions(q, values);
  if (!options.includeArchived && !q.trim() && tag === undefined && list === undefined && status !== 'failed' && filter !== 'favorites')
    where.push('i.archived_at IS NULL');
  if (tag !== undefined) { where.push('i.id IN (SELECT it.item_id FROM item_tags it WHERE it.tag_id=(SELECT id FROM tags WHERE name=?))'); values.push(tag); }
  if (list !== undefined) { where.push('i.id IN (SELECT li.item_id FROM list_items li WHERE li.list_id=?)'); values.push(list); }
  if (status === 'failed') where.push(`(i.status='failed' OR i.fetch_status='failed')`);
  if (filter === 'unread') where.push('i.read_at IS NULL');
  if (filter === 'favorites') where.push('i.favorited_at IS NOT NULL');
  if (cursor !== undefined) {
    let decoded: unknown;
    try { decoded = JSON.parse(atob(cursor)); } catch { throw new LibraryError('invalid_cursor'); }
    if (!Array.isArray(decoded) || (oldest ? decoded.length !== 3 || decoded[2] !== 'oldest' : decoded.length !== 2) || !Number.isSafeInteger(decoded[0]) || typeof decoded[1] !== 'string' || decoded[1].length > 200) throw new LibraryError('invalid_cursor');
    where.push(`(i.created_at,i.id)${oldest ? '>' : '<'}(?,?)`); values.push(decoded[0], decoded[1]);
  }
  const rows = (await db.prepare(`SELECT ${cardColumns}
    FROM items i ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY i.created_at ${direction},i.id ${direction} LIMIT ${limit + 1}`).bind(...values).all()).results;
  const page = rows.slice(0, limit), last = page.at(-1);
  return { items: page.map(toCard), next_cursor: rows.length > limit && last ? btoa(JSON.stringify(oldest ? [last.created_at, last.id, 'oldest'] : [last.created_at, last.id])) : null };
}
libraryRoutes.get('/items', async c => {
  const { q, tag, list, status, filter, order, cursor } = c.req.query();
  try { return c.json(await listItems(c.env.DB, { q, tag, list, status, filter, order, cursor })); }
  catch (error) { if (error instanceof LibraryError) return c.json({ error: error.message }, error.status); throw error; }
});
libraryRoutes.delete('/items/:id', async c => {
  const result = await c.env.DB.prepare('DELETE FROM items WHERE id=?').bind(c.req.param('id')).run();
  return result.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404);
});
libraryRoutes.post('/items/:id/read', async c => {
  const id = c.req.param('id'), db = c.env.DB;
  let body: unknown = {};
  if (c.req.header('content-type')?.includes('application/json')) {
    const raw = await c.req.text();
    if (raw) { try { body = JSON.parse(raw); } catch { return c.json({ error: 'invalid_watermark' }, 400); } }
  }
  if (!object(body) || Object.keys(body).some(k => k !== 'watermark')) return c.json({ error: 'invalid_watermark' }, 400);
  const watermark = body.watermark;
  const validPoint = (v: unknown): v is [number, string] => Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && v[0] >= 0 && text(v[1], 200);
  if (watermark != null && (!object(watermark) || Object.keys(watermark).sort().join(',') !== 'from,ids,to' || !Array.isArray(watermark.ids) || !watermark.ids.every(id => text(id, 200)) || !validPoint(watermark.from) || !validPoint(watermark.to) || watermark.from[0] > watermark.to[0] || (watermark.from[0] === watermark.to[0] && watermark.from[1] > watermark.to[1]))) return c.json({ error: 'invalid_watermark' }, 400);
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  if (watermark && object(watermark) && validPoint(watermark.from) && validPoint(watermark.to)) statements.push(
    db.prepare('UPDATE item_addenda SET read_at=? WHERE item_id=? AND read_at IS NULL AND (created_at,id)>=(?,?) AND (created_at,id)<=(?,?) AND id IN (SELECT value FROM json_each(?))').bind(now, id, ...watermark.from, ...watermark.to, JSON.stringify(watermark.ids)));
  statements.push(db.prepare('UPDATE items SET read_at=CASE WHEN EXISTS(SELECT 1 FROM item_addenda WHERE item_id=? AND read_at IS NULL) THEN NULL ELSE COALESCE(read_at,?) END WHERE id=?').bind(id, now, id));
  const results = await db.batch(statements), result = results[results.length - 1];
  if (!result.meta.changes) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true });
});
libraryRoutes.delete('/items/:id/read', async c => {
  const result = await c.env.DB.prepare('UPDATE items SET read_at=NULL WHERE id=?').bind(c.req.param('id')).run();
  return result.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404);
});
libraryRoutes.put('/items/:id/archive', async c => {
  const body: unknown = await c.req.json();
  if (!object(body) || Object.keys(body).some(key => key !== 'archived' && key !== 'restore_unread')
    || typeof body.archived !== 'boolean' || ('restore_unread' in body && typeof body.restore_unread !== 'boolean')
    || (body.archived && body.restore_unread === true))
    return c.json({ error: 'invalid_archive' }, 400);
  const db = c.env.DB, id = c.req.param('id'), now = Date.now();
  type State = { archived_at: number | null; read_at: number | null; has_unread_addenda?: number };
  const returning = `RETURNING archived_at,read_at,EXISTS(
    SELECT 1 FROM item_addenda a WHERE a.item_id=items.id AND a.read_at IS NULL
  ) AS has_unread_addenda`;
  let row: State | null;
  if (body.archived) {
    row = (await db.batch<State>([
      db.prepare('UPDATE item_addenda SET read_at=? WHERE item_id=? AND read_at IS NULL').bind(now, id),
      db.prepare('UPDATE items SET archived_at=COALESCE(archived_at,?),read_at=COALESCE(read_at,?) WHERE id=? RETURNING archived_at,read_at').bind(now, now, id),
    ]))[1].results[0];
  } else if (body.restore_unread) {
    row = (await db.batch<State>([
      db.prepare(`UPDATE item_addenda SET read_at=NULL WHERE item_id=? AND read_at=(
        SELECT archived_at FROM items WHERE id=? AND archived_at IS NOT NULL
      )`).bind(id, id),
      db.prepare(`UPDATE items SET archived_at=NULL,read_at=NULL WHERE id=? ${returning}`).bind(id),
    ]))[1].results[0];
  } else {
    row = await db.prepare(`UPDATE items SET archived_at=NULL WHERE id=? ${returning}`).bind(id).first<State>();
  }
  if (!row) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true, archived: body.archived, ...row, read: row.read_at !== null, has_unread_addenda: !!row.has_unread_addenda });
});
libraryRoutes.put('/items/:id/favorite', async c => {
  const body: unknown = await c.req.json();
  if (!object(body) || Object.keys(body).sort().join(',') !== 'favorite' || typeof body.favorite !== 'boolean')
    return c.json({ error: 'invalid_favorite' }, 400);
  const now = Date.now();
  const row = await c.env.DB.prepare('UPDATE items SET favorited_at=CASE WHEN ? THEN COALESCE(favorited_at,?) ELSE NULL END WHERE id=? RETURNING favorited_at')
    .bind(body.favorite ? 1 : 0, now, c.req.param('id')).first<{ favorited_at: number | null }>();
  if (!row) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true, favorite: row.favorited_at !== null, favorited_at: row.favorited_at });
});
libraryRoutes.put('/items/:id/classification', async c => {
  const body: unknown = await c.req.json();
  if (!object(body) || Object.keys(body).sort().join(',') !== 'list_ids,tags' || !Array.isArray(body.tags) || !Array.isArray(body.list_ids)
    || body.tags.length > 20 || body.list_ids.length > 100 || !body.tags.every(v => text(v, 64)) || !body.list_ids.every(v => text(v, 200))) return c.json({ error: 'invalid_classification' }, 400);
  const id = c.req.param('id'), db = c.env.DB;
  if (!await db.prepare('SELECT id FROM items WHERE id=?').bind(id).first()) return c.json({ error: 'not_found' }, 404);
  const names = [...new Set((body.tags as string[]).map(v => v.normalize('NFKC').trim()))];
  if (names.some(v => !v || [...v].length > 64)) return c.json({ error: 'invalid_classification' }, 400);
  const intents = tagIntents(names), tags = JSON.stringify(intents);
  const listIds = [...new Set(body.list_ids as string[])];
  const found = await db.prepare('SELECT COUNT(*) AS n FROM lists WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(listIds)).first<{ n: number }>();
  if (found?.n !== listIds.length) return c.json({ error: 'invalid_classification' }, 400);
  // A batch is a transaction. AI saveSummary checks the manual flags inside its
  // own transaction, so whichever runs first, this complete manual edit wins.
  // Tag creation and assignment share the batch, and keys resolve in SQL, so a
  // concurrent merge can only turn a key into an alias.
  const guard = 'EXISTS(SELECT 1 FROM items WHERE id=?)';
  await db.batch([
    db.prepare('UPDATE items SET tags_manual=1,lists_manual=1 WHERE id=?').bind(id),
    db.prepare('DELETE FROM item_tags WHERE item_id=?').bind(id),
    db.prepare(insertTagsSql(guard)).bind(tags, id),
    db.prepare(insertItemTagsSql(guard, null)).bind(id, tags, id),
    db.prepare('DELETE FROM list_items WHERE item_id=?').bind(id),
    db.prepare(`INSERT INTO list_items(list_id,item_id,added_by,added_at) SELECT value,?,'user',? FROM json_each(?)`).bind(id, Date.now(), JSON.stringify(listIds)),
  ]);
  return c.json({ ok: true });
});
libraryRoutes.post('/tags/suggestions', suggestTags);
libraryRoutes.post('/tags/apply', applyTagSuggestions);
libraryRoutes.get('/tags', async c => {
  const order = c.req.query('sort') === 'name' ? 't.name COLLATE NOCASE' : 'count DESC,t.name COLLATE NOCASE';
  return c.json((await c.env.DB.prepare(`SELECT t.id,t.name,COUNT(it.item_id) AS count FROM tags t JOIN item_tags it ON it.tag_id=t.id GROUP BY t.id ORDER BY ${order}`).all()).results);
});
libraryRoutes.get('/lists', async c => c.json((await c.env.DB.prepare(`SELECT l.*,COUNT(li.item_id) AS count FROM lists l LEFT JOIN list_items li ON li.list_id=l.id GROUP BY l.id ORDER BY l.created_at,l.id`).all()).results));
const validList = (b: unknown): b is { name: string; icon: string; description: string } => object(b) && Object.keys(b).sort().join(',') === 'description,icon,name'
  && text(b.name, 100) && text(b.icon, 16) && text(b.description, 2000, true);
export async function createList(db: D1Database, body: unknown) {
  if (!validList(body)) throw new LibraryError('invalid_list');
  const id = crypto.randomUUID();
  const result = await db.prepare(`INSERT INTO lists(id,name,icon,description,created_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM lists)<100`)
    .bind(id, body.name.trim(), body.icon.trim(), body.description.trim(), Date.now()).run();
  if (!result.meta.changes) throw new LibraryError('list_limit', 409);
  return { id };
}
export async function updateList(db: D1Database, id: string, body: unknown) {
  if (!validList(body)) throw new LibraryError('invalid_list');
  const result = await db.prepare('UPDATE lists SET name=?,icon=?,description=? WHERE id=?')
    .bind(body.name.trim(), body.icon.trim(), body.description.trim(), id).run();
  if (!result.meta.changes) throw new LibraryError('not_found', 404);
  return { ok: true };
}
export async function deleteList(db: D1Database, id: string) {
  const result = await db.prepare('DELETE FROM lists WHERE id=?').bind(id).run();
  if (!result.meta.changes) throw new LibraryError('not_found', 404);
  return { ok: true };
}
libraryRoutes.post('/lists', async c => {
  try { return c.json(await createList(c.env.DB, await c.req.json()), 201); }
  catch (error) { if (error instanceof LibraryError) return c.json({ error: error.message }, error.status); throw error; }
});
libraryRoutes.put('/lists/:id', async c => {
  try { return c.json(await updateList(c.env.DB, c.req.param('id'), await c.req.json())); }
  catch (error) { if (error instanceof LibraryError) return c.json({ error: error.message }, error.status); throw error; }
});
libraryRoutes.delete('/lists/:id', async c => {
  try { return c.json(await deleteList(c.env.DB, c.req.param('id'))); }
  catch (error) { if (error instanceof LibraryError) return c.json({ error: error.message }, error.status); throw error; }
});
libraryRoutes.post('/lists/:id/delete-items', async c => {
  const body: unknown = await c.req.json();
  if (!object(body) || Object.keys(body).join(',') !== 'expected_count') return c.json({ error: 'invalid_request' }, 400);
  try { return c.json(await removeListItems(c.env.DB, c.req.param('id'), body.expected_count)); }
  catch (error) { if (error instanceof LibraryError) return c.json({ error: error.message }, error.status); throw error; }
});
libraryRoutes.get('/export', async c => {
  const db = c.env.DB, cursor = c.req.query('cursor');
  let after = 0, upper: number, exportedAt: number;
  if (cursor !== undefined) {
    let decoded: unknown;
    try { decoded = JSON.parse(atob(cursor)); } catch { return c.json({ error: 'invalid_cursor' }, 400); }
    if (!Array.isArray(decoded) || decoded.length !== 3 || !decoded.every(Number.isSafeInteger)
      || decoded[0] < 0 || decoded[1] < decoded[0] || decoded[2] < 0) return c.json({ error: 'invalid_cursor' }, 400);
    [after, upper, exportedAt] = decoded;
  } else {
    upper = (await db.prepare('SELECT MAX(rowid) AS n FROM items').first<{ n: number | null }>())?.n ?? 0;
    exportedAt = Date.now();
  }
  // A fixed number of D1 queries per request, never a loop inside the Worker.
  // Metadata is sent once; subsequent pages contain only allowed item fields.
  const statements = [db.prepare(`SELECT i.rowid AS export_row,${itemFields},${tagsSql} AS tags,${listsSql} AS lists,
    (SELECT json_group_array(json_object('id',a.id,'text',a.text,'source_url',a.source_url,'author',a.author,'created_at',a.created_at,'read_at',a.read_at)) FROM item_addenda a WHERE a.item_id=i.id) AS addenda
    FROM items i WHERE i.rowid>? AND i.rowid<=? ORDER BY i.rowid LIMIT 201`).bind(after, upper)];
  if (cursor === undefined) statements.push(
    db.prepare('SELECT id,name FROM tags ORDER BY name'),
    db.prepare('SELECT id,name,icon,description,created_at FROM lists ORDER BY created_at,id'));
  const [rows, tags, lists] = await db.batch<Record<string, unknown>>(statements), page = rows.results.slice(0, 200), last = page.at(-1);
  c.header('Cache-Control', 'no-store');
  return c.json({ version: 1, exported_at: exportedAt,
    ...(tags ? { tags: tags.results, lists: lists.results } : {}),
    items: page.map(({ export_row: _, addenda, ...row }) => ({ ...decodeItem(row), addenda: JSON.parse(String(addenda)) })),
    next_cursor: rows.results.length > 200 && last ? btoa(JSON.stringify([last.export_row, upper, exportedAt])) : null });
});
