import { createHash } from 'node:crypto';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { dedupeKey, normalizeUrl } from '../src/shared/url.ts';

type RecordValue = Record<string, unknown>;
export type ExportData = { bookmarks: RecordValue[]; tags: RecordValue[]; lists: RecordValue[]; memberships: RecordValue[] };
export type ImportedItem = {
  id: string; url: string; canonicalUrl: string; kind: 'x' | 'web'; title: string | null; author: string | null;
  createdAt: number; text: string | null; fetchStatus: 'pending' | 'done'; tagNames: Set<string>;
};
const string = (value: unknown) => typeof value === 'string' ? value.replaceAll('\0', '').trim() : '';
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
export function stableId(kind: string, value: string) {
  const hex = createHash('sha256').update(`linkshelf:karakeep:${kind}:${value}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export function sourceTitle(content: RecordValue, bookmark: RecordValue) {
  return (string(content.title) || string(bookmark.title)).slice(0, 500) || null;
}
// parse5 is an inert HTML parser: scripts, assets and event handlers are never run.
export function htmlToText(input: unknown): string {
  if (!string(input)) return '';
  if ((input as string).length > 8 * 1024 * 1024) throw new Error('html_input_too_large');
  const ignored = new Set(['head', 'script', 'style', 'template', 'noscript', 'svg', 'iframe', 'object']);
  const blocks = new Set(['p', 'div', 'section', 'article', 'main', 'br', 'hr', 'li', 'blockquote', 'pre', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  const pieces: string[] = [];
  const stack: (DefaultTreeAdapterTypes.Node | string)[] = [parse(input as string)];
  while (stack.length) {
    const node = stack.pop()!;
    if (typeof node === 'string') { pieces.push(node); continue; }
    if (node.nodeName === '#text') { pieces.push((node as DefaultTreeAdapterTypes.TextNode).value); continue; }
    const tag = 'tagName' in node ? node.tagName : '';
    if (ignored.has(tag)) continue;
    if (blocks.has(tag)) { pieces.push('\n'); if (tag !== 'br' && tag !== 'hr') stack.push('\n'); }
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
  }
  return pieces.join('').replaceAll('\0', '').replace(/[\t\r\f ]+/g, ' ').replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, 30_000);
}
export function convertExport(data: ExportData) {
  const tags = new Map<string, string>();
  for (const tag of data.tags) {
    const id = string(tag.id), name = string(tag.name);
    if (!id || !name || tags.has(id)) throw new Error('invalid_export_tag');
    tags.set(id, name);
  }
  const items = new Map<string, ImportedItem>(), bookmarkUrls = new Map<string, string>();
  let links = 0, texts = 0, duplicates = 0;
  for (const bookmark of data.bookmarks) {
    const content = object(bookmark.content);
    if (content.type === 'text') { texts++; continue; }
    if (content.type !== 'link' || !string(bookmark.id)) throw new Error('invalid_export_bookmark');
    links++;
    let normalized: ReturnType<typeof normalizeUrl>;
    try { normalized = normalizeUrl(string(content.url)); } catch { throw new Error('invalid_export_url'); }
    const createdAt = Date.parse(string(bookmark.createdAt));
    if (!Number.isSafeInteger(createdAt)) throw new Error('invalid_export_created_at');
    const canonicalUrl = normalized.canonicalUrl;
    if (bookmarkUrls.has(string(bookmark.id))) throw new Error('duplicate_export_bookmark_id');
    bookmarkUrls.set(string(bookmark.id), canonicalUrl);
    const text = normalized.kind === 'x' ? htmlToText(content.description) : htmlToText(content.htmlContent);
    const candidate: ImportedItem = { id: stableId('item', canonicalUrl), url: string(content.url), canonicalUrl,
      kind: normalized.kind, title: sourceTitle(content, bookmark), author: string(content.author).slice(0, 300) || null,
      createdAt, text: text || null, fetchStatus: normalized.kind === 'web' && text ? 'done' : 'pending', tagNames: new Set() };
    const previous = items.get(canonicalUrl);
    // Keep the earliest saved copy and union classifications across duplicates.
    const item = previous && previous.createdAt <= createdAt ? previous : candidate;
    if (previous) { duplicates++; for (const name of previous.tagNames) item.tagNames.add(name); }
    if (!Array.isArray(bookmark.tags)) throw new Error('invalid_export_bookmark_tags');
    for (const attached of bookmark.tags) {
      const name = tags.get(string(object(attached).id));
      if (!name) throw new Error('unknown_export_tag');
      item.tagNames.add(name);
    }
    items.set(canonicalUrl, item);
  }
  const lists = data.lists.map(list => {
    const originalId = string(list.id), name = string(list.name);
    if (!originalId || !name) throw new Error('invalid_export_list');
    return { originalId, id: stableId('list', originalId), name, icon: name === 'Cloudflare' ? '☁️' : string(list.icon) || '📁',
      description: name === 'Cloudflare' ? 'Cloudflare の製品・運用に関するもの' : string(list.description),
      urls: new Set<string>() };
  });
  if (new Set(lists.map(list => list.originalId)).size !== lists.length) throw new Error('duplicate_export_list_id');
  if (new Set(lists.map(list => list.name)).size !== lists.length) throw new Error('duplicate_export_list_name');
  for (const membership of data.memberships) {
    const list = lists.find(list => list.originalId === string(membership.listId));
    if (!list) throw new Error('unknown_export_list');
    const url = bookmarkUrls.get(string(membership.bookmarkId));
    if (url) list.urls.add(url);
    else if (!data.bookmarks.some(b => string(b.id) === string(membership.bookmarkId) && object(b.content).type === 'text')) throw new Error('unknown_export_member');
  }
  const rows = [...items.values()].sort((a, b) => a.createdAt - b.createdAt || a.canonicalUrl.localeCompare(b.canonicalUrl));
  return { items: rows, tags: [...new Set(tags.values())], lists, stats: {
    bookmarks: data.bookmarks.length, links, excluded_text: texts, duplicates, imported: rows.length,
    x: rows.filter(row => row.kind === 'x').length, web: rows.filter(row => row.kind === 'web').length,
    tags: tags.size, unique_tag_names: new Set(tags.values()).size, tag_memberships: rows.reduce((n, row) => n + row.tagNames.size, 0),
    lists: lists.length, list_memberships: lists.reduce((n, list) => n + list.urls.size, 0),
    created_at_min: rows.length ? new Date(rows[0].createdAt).toISOString() : null,
    created_at_max: rows.length ? new Date(rows[rows.length - 1].createdAt).toISOString() : null,
    with_body: rows.filter(row => row.text).length, web_with_body: rows.filter(row => row.kind === 'web' && row.text).length,
    x_with_description: rows.filter(row => row.kind === 'x' && row.text).length,
    fetch_pending: rows.filter(row => row.fetchStatus === 'pending').length,
  } };
}
export type ConvertedExport = ReturnType<typeof convertExport>;
export function sqlValue(value: string | number | null): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('invalid_sql_number');
    return String(value);
  }
  if (value.includes('\0')) throw new Error('invalid_sql_nul');
  return `'${value.replaceAll("'", "''")}'`;
}
export function importStatements(data: ConvertedExport): string[] {
  // Fail before any writes, including when replaying an import into an existing
  // DB. CASE evaluates json() only on ambiguity; the error contains no data.
  const statements: string[] = data.lists.map(list => `SELECT CASE WHEN COUNT(*)>1 THEN json('duplicate_import_list_name') ELSE 1 END AS list_name_unique FROM lists WHERE name=${sqlValue(list.name)};`);
  for (const name of data.tags) statements.push(`INSERT OR IGNORE INTO tags(id,name) VALUES(${sqlValue(stableId('tag', name))},${sqlValue(name)});`);
  for (const list of data.lists) statements.push(`INSERT OR IGNORE INTO lists(id,name,icon,description,created_at) SELECT ${[list.id, list.name, list.icon, list.description, data.items[0]?.createdAt ?? 0].map(sqlValue).join(',')} WHERE NOT EXISTS(SELECT 1 FROM lists WHERE name=${sqlValue(list.name)});`);
  for (const item of data.items) {
    // Cron cannot observe partially imported classifications. The final statement
    // releases only new rows carrying this marker; replays preserve existing state.
    const key = dedupeKey(item.canonicalUrl);
    statements.push(`INSERT OR IGNORE INTO items(id,url,canonical_url,kind,source_title,author,content_text,fetch_status,source,created_at,status,ai_runs,ai_retryable,fetch_retryable,error,dedupe_key) VALUES(${[item.id, item.url, item.canonicalUrl, item.kind, item.title, item.author, item.text, item.fetchStatus, 'karakeep', item.createdAt, 'pending', 0, 0, 0, 'karakeep_import_staged', key].map(sqlValue).join(',')});`);
    // The saved X post is a canonical post ID, so a later save of the same post
    // matches before the first fetch. Select by URL so replays attach safely.
    if (key.startsWith('x:')) statements.push(`INSERT OR IGNORE INTO item_posts(post_id,item_id) SELECT ${sqlValue(key.slice(2))},id FROM items WHERE canonical_url=${sqlValue(item.canonicalUrl)};`);
    for (const name of item.tagNames) statements.push(`INSERT OR IGNORE INTO item_tags(item_id,tag_id) SELECT i.id,t.id FROM items i,tags t WHERE i.canonical_url=${sqlValue(item.canonicalUrl)} AND t.name=${sqlValue(name)};`);
  }
  for (const list of data.lists) for (const url of list.urls) statements.push(`INSERT OR IGNORE INTO list_items(list_id,item_id,added_by,added_at) SELECT l.id,i.id,'user',i.created_at FROM lists l,items i WHERE l.id=${resolvedListId(list.name)} AND i.canonical_url=${sqlValue(url)};`);
  // One bounded release per chunk. All classifications have been inserted before
  // any release. No change to rows already processed, retried, paused or edited.
  for (let offset = 0; offset < data.items.length; offset += 100) statements.push(`UPDATE items SET ai_retryable=1,fetch_retryable=1,error=NULL WHERE source='karakeep' AND error='karakeep_import_staged' AND ai_runs=0 AND fetch_attempts=0 AND id IN(${data.items.slice(offset, offset + 100).map(item => sqlValue(item.id)).join(',')});`);
  return statements;
}
// Resolve only an unambiguous name. Settings and membership verification must
// refer to this same ID, rather than independently matching different namesakes.
function resolvedListId(name: string): string {
  return `(SELECT MIN(id) FROM lists WHERE name=${sqlValue(name)} HAVING COUNT(*)=1)`;
}
export function splitStatements(statements: string[], maxStatements = 40, maxBytes = 250_000): string[] {
  const files: string[] = []; let batch: string[] = [], bytes = 0;
  for (const sql of statements) {
    const size = Buffer.byteLength(sql + '\n');
    // D1's per-statement ceiling is 100,000 bytes. Fail before writing any files.
    if (size > 95_000 || size > maxBytes) throw new Error('sql_statement_too_large');
    if (batch.length && (batch.length >= maxStatements || bytes + size > maxBytes)) { files.push(batch.join('\n') + '\n'); batch = []; bytes = 0; }
    batch.push(sql); bytes += size;
  }
  if (batch.length) files.push(batch.join('\n') + '\n');
  return files;
}
export function verificationStatements(data: ConvertedExport): string[] {
  const statements = [`SELECT COUNT(*) AS imported_items,COUNT(*)-COUNT(DISTINCT canonical_url) AS duplicate_urls,
    SUM(kind='x') AS x,SUM(kind='web') AS web,SUM(ai_runs=0) AS first_run_eligible,
    SUM(status='pending') AS ai_pending,SUM(fetch_status='pending') AS fetch_pending,COUNT(CASE WHEN error='karakeep_import_staged' THEN 1 END) AS staged_items,
    SUM(length(trim(COALESCE(content_text,'')))>0) AS with_body,
    MIN(created_at) AS created_at_min,MAX(created_at) AS created_at_max FROM items WHERE source='karakeep';`];
  for (let offset = 0; offset < data.items.length; offset += 25) {
    const rows = data.items.slice(offset, offset + 25);
    statements.push(`WITH expected(url,stamp,kind) AS (VALUES ${rows.map(item => `(${[item.canonicalUrl, item.createdAt, item.kind].map(sqlValue).join(',')})`).join(',')}) SELECT COUNT(*) AS checked_items,SUM(NOT EXISTS(SELECT 1 FROM items i WHERE i.canonical_url=e.url AND i.created_at=e.stamp AND i.kind=e.kind)) AS mismatches FROM expected e;`);
  }
  for (const name of data.tags) statements.push(`SELECT COUNT(*)!=1 AS mismatches FROM tags WHERE name=${sqlValue(name)};`);
  for (const item of data.items) for (const name of item.tagNames) statements.push(`SELECT NOT EXISTS(SELECT 1 FROM item_tags it JOIN items i ON i.id=it.item_id JOIN tags t ON t.id=it.tag_id WHERE i.canonical_url=${sqlValue(item.canonicalUrl)} AND t.name=${sqlValue(name)}) AS mismatches;`);
  for (const list of data.lists) {
    statements.push(`SELECT COUNT(*)!=1 AS mismatches FROM lists WHERE id=${resolvedListId(list.name)} AND icon=${sqlValue(list.icon)} AND description=${sqlValue(list.description)};`);
    for (const url of list.urls) statements.push(`SELECT NOT EXISTS(SELECT 1 FROM list_items li JOIN items i ON i.id=li.item_id WHERE li.list_id=${resolvedListId(list.name)} AND i.canonical_url=${sqlValue(url)} AND li.added_by='user') AS mismatches;`);
  }
  statements.push(`SELECT COUNT(*) AS tag_memberships FROM item_tags WHERE item_id IN(SELECT id FROM items WHERE source='karakeep');`);
  statements.push(`SELECT COUNT(*) AS list_memberships FROM list_items WHERE item_id IN(SELECT id FROM items WHERE source='karakeep');`);
  return statements;
}
