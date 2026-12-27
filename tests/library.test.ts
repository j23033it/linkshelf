import { relatedItems, resurface } from '../src/server/library';
import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/server';
import { sha256 } from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME } from '../src/server/auth/session';
import { mockQueue } from './queue-mock';
import { collectExport, type ExportPage } from '../src/client/export';
import { saveSummary } from '../src/server/ai/process';
import { countingDb } from './counting-db';

const origin = 'http://localhost:5173', jobs = mockQueue();
let cookie: string;
beforeEach(async () => {
  const token = crypto.randomUUID(), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
    .bind('session', await sha256(token), now, now, now + SESSION_LIFETIME).run();
  cookie = `${SESSION_COOKIE}=${token}`;
});
async function request(path: string, method = 'GET', body?: unknown, authenticated = true, requestOrigin = origin, observedQueries?: string[], suppliedDb?: D1Database) {
  const db = observedQueries ? new Proxy(env.DB, { get(target, property) {
    if (property === 'prepare') return (sql: string) => { observedQueries.push(sql); return target.prepare(sql); };
    const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
  } }) : suppliedDb ?? env.DB;
  return app.request(origin + '/api' + path, { method, headers: { ...(authenticated ? { Cookie: cookie } : {}), Origin: requestOrigin, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) }, { ...env, DB: db, JOBS: jobs, APP_ORIGIN: origin }, createExecutionContext());
}
async function insert(id: string, created = 100, title = '日本語の開発資料') {
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,source_title,content_text,detail_summary,quoted_content,fetch_status)
    VALUES(?,?,?,'web','web',?,?,? ,?,?, 'done')`).bind(id, `https://example.com/${id}`, `https://example.com/${id}`, created, title,
      '本文には学習と日本の情報。記号 % _ \\ " * NEAR(a) OR を含む。', JSON.stringify({ points: ['要点'], summary: '詳細な要約です' }),
      JSON.stringify([{ post_id: '1', url: 'https://x.com/test/status/1', author: { name: '引用者', screen_name: 'test' }, text: '引用の中の固有語' }])).run();
}
type Page = { items: { id: string; read: boolean; favorite: boolean; tags: { name: string }[] }[]; next_cursor: string | null };
const page = async (path = '/items') => (await request(path)).json() as Promise<Page>;

describe('library APIs', () => {
  it('walks tied pages in reverse and rejects mismatched cursors', async () => {
    const ids = Array.from({ length: 43 }, (_, i) => String(i).padStart(2, '0'));
    for (const id of ids) await insert(id, Math.floor(Number(id) / 7));
    expect(await page()).toEqual(await page('/items?order=newest'));
    for (const order of ['oldest', 'newest']) {
      const path = '/items?order=' + order;
      let result = await page(path);
      const token = encodeURIComponent(result.next_cursor!);
      const wrong = await request('/items?order=' + (order === 'oldest' ? 'newest' : 'oldest') + '&cursor=' + token);
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toEqual({ error: 'invalid_cursor' });
      const all = [...result.items];
      for (let i = 0; i < 2; i++) {
        result = await page(path + '&cursor=' + encodeURIComponent(result.next_cursor!));
        all.push(...result.items);
      }
      expect(result.next_cursor).toBeNull();
      expect(all.map(item => item.id)).toEqual(order === 'oldest' ? ids : [...ids].reverse());
    }
    for (const value of ['', 'asc']) {
      const response = await request('/items?order=' + value);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_order' });
    }
  });

  it('orders filtered and searched items by oldest save first', async () => {
    await insert('a', 2); await insert('b', 1); await insert('c', 3, 'other');
    await request('/items/c/read', 'POST');
    await env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('l','test',100)").run();
    for (const id of ['a', 'b']) {
      await request('/items/' + id + '/favorite', 'PUT', { favorite: true });
      await request('/items/' + id + '/classification', 'PUT', { tags: ['test'], list_ids: ['l'] });
    }
    for (const query of ['filter=unread', 'filter=favorites', 'tag=test', 'list=l', 'q=日本語', 'q=開発'])
      expect((await page('/items?order=oldest&' + query)).items.map(item => item.id)).toEqual(['b', 'a']);
  });

  it('paginates 20 items with stable timestamp ties, even with intervening insert/delete', async () => {
    for (let i = 0; i < 43; i++) await insert(String(i).padStart(2, '0'));
    const first = await page(); expect(first.items).toHaveLength(20); expect(first.items[0].id).toBe('42');
    await insert('new', 101); await request('/items/42', 'DELETE');
    const second = await page(`/items?cursor=${encodeURIComponent(first.next_cursor!)}`);
    const third = await page(`/items?cursor=${encodeURIComponent(second.next_cursor!)}`);
    expect(second.items).toHaveLength(20); expect(third.items).toHaveLength(3); expect(third.next_cursor).toBeNull();
    expect(new Set([...first.items, ...second.items, ...third.items].map(i => i.id)).size).toBe(43);
    expect((await request('/items?cursor=bad')).status).toBe(400);
    const raw = await (await request('/items')).text(); expect(raw).not.toContain('content_text'); expect(raw).not.toContain('detail_summary');
  });
  it('supports Japanese short/long terms in every field and literal FTS operators/punctuation', async () => {
    await insert('match'); await insert('other', 101, 'unrelated');
    await env.DB.prepare('UPDATE items SET content_text=NULL,detail_summary=NULL,quoted_content=NULL WHERE id=?').bind('other').run();
    for (const q of ['日', '日本', '日本語', '開発資料', '学習', '詳細な', '固有語', '"', '*', '%', '_', '\\', 'NEAR(a)', 'OR', '記号 %', '日本 学習', '" OR *']) {
      expect((await page('/items?q=' + encodeURIComponent(q))).items.map(i => i.id), q).toEqual(['match']);
    }
    for (const q of ['NEAR(不存在)', '不存在', '%%', '__', '*NEAR*']) expect((await page('/items?q=' + encodeURIComponent(q))).items, q).toEqual([]);
    expect((await request('/items?q=' + 'a'.repeat(301))).status).toBe(400);
  });
  it('creates/edits/deletes lists, counts tags/lists, filters both, and parses detail JSON', async () => {
    await insert('a'); await insert('b');
    const response = await request('/lists', 'POST', { name: '読む', icon: '📖', description: '長文を読むための資料' });
    expect(response.status).toBe(201); const { id } = await response.json() as { id: string };
    expect((await request('/items/a/classification', 'PUT', { tags: ['日本語', '日本語', '学習'], list_ids: [id] })).status).toBe(200);
    expect((await request('/items/b/classification', 'PUT', { tags: ['学習'], list_ids: [] })).status).toBe(200);
    expect((await page('/items?tag=' + encodeURIComponent('日本語'))).items.map(i => i.id)).toEqual(['a']);
    expect((await page('/items?list=' + id + '&tag=' + encodeURIComponent('学習'))).items.map(i => i.id)).toEqual(['a']);
    expect(await (await request('/tags')).json()).toMatchObject([{ name: '学習', count: 2 }, { name: '日本語', count: 1 }]);
    expect(await (await request('/tags?sort=name')).json()).toMatchObject([{ name: '学習' }, { name: '日本語' }]);
    expect(await (await request('/lists')).json()).toMatchObject([{ id, count: 1 }]);
    const detail = await (await request('/items/a')).json();
    expect(detail).toMatchObject({ detail_summary: { points: ['要点'], summary: '詳細な要約です' }, thread_partial: false, tags_manual: true, fetch_status: 'done', lists: [{ id, added_by: 'user' }], quoted_content: [{ text: '引用の中の固有語' }] });
    expect((await request(`/lists/${id}`, 'PUT', { name: '読む資料', icon: '🔖', description: '変更した説明' })).status).toBe(200);
    expect((await request(`/lists/${id}`, 'DELETE')).status).toBe(200);
    expect((await request('/items/a')).status).toBe(200); expect((await page()).items).toHaveLength(2);
    expect(await (await request('/lists')).json()).toEqual([]);
  });
  it('manual selections, including removals, survive an in-flight AI summary', async () => {
    await insert('a');
    const list = await (await request('/lists', 'POST', { name: '資料', icon: '📖', description: '' })).json() as { id: string };
    await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim' WHERE id='a'").run();
    await request('/items/a/classification', 'PUT', { tags: ['手動'], list_ids: [] });
    await saveSummary(env.DB, 'a', 'claim', { title: '新しい要約', points: ['1', '2', '3'], summary: '本文', tags: ['AI分類'], list_ids: [list.id], quote_translations: [] });
    expect(await (await request('/items/a')).json()).toMatchObject({ status: 'done', tags: [{ name: '手動' }], lists: [] });
    expect((await request('/items/a/classification', 'PUT', { tags: [], list_ids: [list.id] })).status).toBe(200);
    expect(await (await request('/items/a')).json()).toMatchObject({ tags: [], lists: [{ added_by: 'user' }] });
    expect((await request('/items/a/classification', 'PUT', { tags: ['x'], list_ids: ['missing'] })).status).toBe(400);
    expect((await request('/items/missing/classification', 'PUT', { tags: [], list_ids: [] })).status).toBe(404);
    expect((await request('/lists', 'POST', { name: '', icon: '📖', description: '' })).status).toBe(400);
  });
  it('returns saved quote translations in item detail without exposing them on cards', async () => {
    await insert('a');
    const quote_translations = [{ id: '1', text: '引用の日本語訳' }];
    const detail_summary = { points: ['要点'], summary: '要約', quote_translations };
    await env.DB.prepare("UPDATE items SET detail_summary=? WHERE id='a'").bind(JSON.stringify(detail_summary)).run();
    expect(await (await request('/items/a')).json()).toMatchObject({ detail_summary });
    expect((await page()).items[0]).not.toHaveProperty('detail_summary');
    expect((await page()).items[0]).not.toHaveProperty('quote_translations');
  });
  it('filters only AI-summary or content-fetch failures with status=failed', async () => {
    await insert('ai-failed', 101, '要約に失敗した資料'); await env.DB.prepare("UPDATE items SET status='failed' WHERE id='ai-failed'").run();
    await insert('fetch-failed', 102, '本文を取得できなかった資料'); await env.DB.prepare("UPDATE items SET fetch_status='failed' WHERE id='fetch-failed'").run();
    await insert('done', 103); await env.DB.prepare("UPDATE items SET status='done' WHERE id='done'").run();
    await insert('pending', 104);
    expect((await page('/items?status=failed')).items.map(i => i.id)).toEqual(['fetch-failed', 'ai-failed']);
    expect((await request('/items?status=bad')).status).toBe(400);
    const list = await (await request('/lists', 'POST', { name: '失敗', icon: '📖', description: '' })).json() as { id: string };
    await request('/items/ai-failed/classification', 'PUT', { tags: ['失敗'], list_ids: [list.id] });
    expect((await page('/items?status=failed&tag=' + encodeURIComponent('失敗'))).items.map(i => i.id)).toEqual(['ai-failed']);
    expect((await page('/items?status=failed&list=' + list.id)).items.map(i => i.id)).toEqual(['ai-failed']);
    expect((await page('/items?status=failed&q=' + encodeURIComponent('要約に失敗'))).items.map(i => i.id)).toEqual(['ai-failed']);
    expect((await page('/items?status=failed&q=' + encodeURIComponent('本文を取得'))).items.map(i => i.id)).toEqual(['fetch-failed']);
  });
  it('deletion cascades classifications/FTS, keeps usage and lists, and returns 404 on repeat', async () => {
    await insert('a');
    await request('/items/a/classification', 'PUT', { tags: ['消去対象'], list_ids: [] });
    await env.DB.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at) VALUES('usage','a','openai','test',1,1,0.01,100)`).run();
    expect((await request('/items/a', 'DELETE')).status).toBe(200);
    expect((await page('/items?q=' + encodeURIComponent('日本語'))).items).toEqual([]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_tags').first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT item_id,estimated_cost FROM ai_usage WHERE id='usage'").first()).toEqual({ item_id: null, estimated_cost: 0.01 });
    expect((await request('/items/a', 'DELETE')).status).toBe(404);
  });
  it('marks read once, keeps GET side-effect free, and can mark unread again', async () => {
    await insert('a');
    expect(await (await request('/items/a')).json()).toMatchObject({ read_at: null, favorited_at: null });
    expect(await (await request('/items/a')).json()).toMatchObject({ read_at: null });
    expect(await (await request('/items/a/read', 'POST')).json()).toEqual({ ok: true });
    const first = await env.DB.prepare('SELECT read_at FROM items WHERE id=?').bind('a').first<{ read_at: number }>();
    expect(first!.read_at).toBeGreaterThan(0);
    expect((await request('/items/a/read', 'POST')).status).toBe(200);
    expect(await env.DB.prepare('SELECT read_at FROM items WHERE id=?').bind('a').first()).toEqual(first);
    expect((await request('/items/a/read', 'DELETE')).status).toBe(200);
    expect(await (await request('/items/a')).json()).toMatchObject({ read_at: null });
    for (const method of ['POST', 'DELETE']) expect((await request('/items/missing/read', method)).status).toBe(404);
  });
  it('toggles favorites without changing an existing timestamp and validates the exact body', async () => {
    await insert('a');
    await env.DB.prepare("UPDATE items SET favorited_at=123 WHERE id='a'").run();
    expect(await (await request('/items/a/favorite', 'PUT', { favorite: true })).json()).toEqual({ ok: true, favorite: true, favorited_at: 123 });
    expect(await (await request('/items/a/favorite', 'PUT', { favorite: false })).json()).toEqual({ ok: true, favorite: false, favorited_at: null });
    expect(await (await request('/items/a/favorite', 'PUT', { favorite: false })).json()).toEqual({ ok: true, favorite: false, favorited_at: null });
    for (const body of [{}, { favorite: 'yes' }, { favorite: true, extra: true }, null]) {
      const response = await request('/items/a/favorite', 'PUT', body);
      expect(response.status).toBe(400); expect(await response.json()).toEqual({ error: 'invalid_favorite' });
    }
    expect((await request('/items/missing/favorite', 'PUT', { favorite: true })).status).toBe(404);
  });
  it('filters unread and favorites with cursors, tags, and read/favorite card flags', async () => {
    for (let i = 0; i < 25; i++) await insert(String(i).padStart(2, '0'), 100 + i);
    await request('/items/00/read', 'POST');
    await request('/items/23/read', 'POST');
    await request('/items/24/favorite', 'PUT', { favorite: true });
    await request('/items/23/favorite', 'PUT', { favorite: true });
    await request('/items/23/classification', 'PUT', { tags: ['お気に入り'], list_ids: [] });
    const all = await page();
    expect(all.items.find(item => item.id === '24')).toMatchObject({ read: false, favorite: true });
    expect(all.items.find(item => item.id === '23')).toMatchObject({ read: true, favorite: true });
    expect(all.items.find(item => item.id === '22')).toMatchObject({ read: false, favorite: false });
    expect(all.items.find(item => item.id === '24')).not.toHaveProperty('read_at');
    const unreadFirst = await page('/items?filter=unread');
    expect(unreadFirst.items).toHaveLength(20); expect(unreadFirst.items.every(item => !item.read)).toBe(true);
    const unreadSecond = await page('/items?filter=unread&cursor=' + encodeURIComponent(unreadFirst.next_cursor!));
    const unreadIds = [...unreadFirst.items, ...unreadSecond.items].map(item => item.id);
    expect(unreadIds).toHaveLength(23); expect(unreadIds).not.toContain('00'); expect(unreadIds).not.toContain('23');
    expect((await page('/items?filter=favorites')).items.map(item => item.id)).toEqual(['24', '23']);
    expect((await page('/items?filter=favorites&tag=' + encodeURIComponent('お気に入り'))).items.map(item => item.id)).toEqual(['23']);
    expect((await page('/items?filter=unread&tag=' + encodeURIComponent('お気に入り'))).items).toEqual([]);
    const invalid = await request('/items?filter=bad');
    expect(invalid.status).toBe(400); expect(await invalid.json()).toEqual({ error: 'invalid_filter' });
  });
  it('exports all bodies and associations with an explicit secret-free schema', async () => {
    for (let i = 0; i < 28; i++) await insert(String(i));
    await env.DB.prepare("UPDATE settings SET ai_api_key_encrypted='secret-ciphertext',ai_api_key_last4='abcd'").run();
    await env.DB.prepare("INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES('t','test','ios','secret-hash',100)").run();
    await request('/items/0/read', 'POST'); await request('/items/0/favorite', 'PUT', { favorite: true });
    const response = await request('/export'), raw = await response.text(), data = JSON.parse(raw);
    expect(response.headers.get('Cache-Control')).toBe('no-store'); expect(data.items).toHaveLength(28); expect(data.next_cursor).toBeNull();
    expect(data.items[0]).toMatchObject({ content_text: expect.any(String), detail_summary: { summary: '詳細な要約です' } });
    expect(data.items.find((item: { id: string }) => item.id === '0')).toMatchObject({ read_at: expect.any(Number), favorited_at: expect.any(Number) });
    expect(data.items.find((item: { id: string }) => item.id === '1')).toMatchObject({ read_at: null, favorited_at: null });
    for (const forbidden of ['secret-ciphertext', 'secret-hash', 'token_hash', 'passkeys', 'sessions', 'ai_api_key', 'ai_claim_id']) expect(raw).not.toContain(forbidden);
    expect(Object.keys(data).sort()).toEqual(['exported_at', 'items', 'lists', 'next_cursor', 'tags', 'version']);
  });
  it('exports 1307 real D1 rows over seven bounded requests and excludes later inserts', async () => {
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1307)
      INSERT INTO items(id,url,canonical_url,kind,source,created_at,content_text)
      SELECT printf('export-%04d',x),'https://example.com/'||x,'https://example.com/'||x,'web','web',x,'body '||x FROM n`).run();
    let calls = 0;
    const data = await collectExport(async path => {
      const queries: string[] = [];
      const response = await request(path.slice(4), 'GET', undefined, true, origin, queries); expect(response.status).toBe(200);
      // Includes the session read: at most five statements initially, two later.
      expect(queries.length).toBeLessThanOrEqual(calls === 0 ? 5 : 2);
      const page = await response.json() as ExportPage;
      expect(page.items.length).toBeLessThanOrEqual(200);
      if (++calls === 1) await insert('after-export', 9999);
      else { expect(page.tags).toBeUndefined(); expect(page.lists).toBeUndefined(); }
      return page;
    });
    expect(calls).toBe(7); expect(data.items).toHaveLength(1307);
    expect(new Set(data.items.map(item => (item as { id: string }).id)).size).toBe(1307);
    for (const cursor of ['bad', btoa('[0,-1,1]'), btoa('[0,1]'), btoa('[0,1,1.2]')])
      expect((await request('/export?cursor=' + encodeURIComponent(cursor))).status).toBe(400);
    expect((await request('/export?cursor=')).status).toBe(400);
  });
  it('uses cursor range search without sorting and classification indexes without a full item scan', async () => {
    const plan = async (sql: string, ...values: (string | number)[]) => (await env.DB.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...values).all()).results.map(row => row.detail).join(' | ');
    const actualPlan = async (path: string, ...values: (string | number)[]) => {
      const queries: string[] = [];
      expect((await request(path, 'GET', undefined, true, origin, queries)).status).toBe(200);
      const sql = queries.find(sql => sql.includes('FROM items i'))!;
      expect(sql).toBeDefined(); return plan(sql, ...values);
    };
    const token = encodeURIComponent(btoa(JSON.stringify([100, 'z'])));
    const cursor = await actualPlan('/items?cursor=' + token, 100, 'z');
    expect(cursor).toContain('SEARCH i USING INDEX items_home_created_at'); expect(cursor).not.toContain('TEMP B-TREE');
    const oldest = await actualPlan('/items?order=oldest&cursor=' + encodeURIComponent(btoa('[100,"z","oldest"]')), 100, 'z');
    expect(oldest).toContain('SEARCH i USING INDEX items_home_created_at');
    expect(oldest).not.toContain('TEMP B-TREE');
    const tag = await actualPlan('/items?tag=rare&cursor=' + token, 'rare', 100, 'z');
    expect(tag).toContain('SEARCH it USING COVERING INDEX item_tags_tag_id'); expect(tag).not.toMatch(/SCAN i(?: |$)/);
    const list = await actualPlan('/items?list=rare&cursor=' + token, 'rare', 100, 'z');
    expect(list).toContain('SEARCH li USING COVERING INDEX sqlite_autoindex_list_items_1'); expect(list).not.toMatch(/SCAN i(?: |$)/);
    // Stable timestamp ties and the cursor still work when both classifications apply.
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<43)
      INSERT INTO items(id,url,canonical_url,kind,source,created_at)
      SELECT printf('filter-%02d',x),'https://example.com/'||x,'https://example.com/'||x,'web','web',100 FROM n`).run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tags(id,name) VALUES('rare','rare')"),
      env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('rare','rare',100)"),
      env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) SELECT id,'rare' FROM items"),
      env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) SELECT 'rare',id,'user',100 FROM items"),
    ]);
    const first = await page('/items?tag=rare&list=rare');
    const second = await page('/items?tag=rare&list=rare&cursor=' + encodeURIComponent(first.next_cursor!));
    expect(first.items).toHaveLength(20); expect(second.items).toHaveLength(20);
    expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(40);
  });
  it('requires session for every read/mutation, and Origin for all mutations', async () => {
    for (const path of ['/items', '/tags', '/lists', '/export']) expect((await request(path, 'GET', undefined, false)).status).toBe(401);
    for (const [path, method, body] of [['/items/a', 'DELETE', undefined], ['/items/a/classification', 'PUT', { tags: [], list_ids: [] }], ['/lists', 'POST', { name: 'x', icon: 'x', description: '' }], ['/lists/a', 'PUT', { name: 'x', icon: 'x', description: '' }], ['/lists/a', 'DELETE', undefined]] as const) {
      expect((await request(path, method, body, false)).status).toBe(401);
      expect((await request(path, method, body, true, 'https://evil.example')).status).toBe(403);
    }
    expect(jobs.send).not.toHaveBeenCalled();
  });
});

it('returns ordered addenda and clears only their unread state on read', async () => {
  await insert('a'); await insert('b');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,author,created_at,read_at) VALUES('later','a','<script>x</script>','https://example.com/2','A',2,NULL),('first','a','first','https://example.com/1',NULL,1,42)").run();
  expect(await (await request('/items/a')).json()).toMatchObject({addenda:[{id:'first',unread:false},{id:'later',text:'<script>x</script>',unread:true}]});
  expect((await page()).items).toEqual(expect.arrayContaining([expect.objectContaining({id:'a',has_unread_addenda:true}), expect.objectContaining({id:'b',has_unread_addenda:false})]));
  const detail = await (await request('/items/a')).json() as {addenda_watermark: unknown};
  expect((await request('/items/a/read','POST', {watermark: detail.addenda_watermark})).status).toBe(200);
  expect(await (await request('/items/a')).json()).toMatchObject({addenda:[{id:'first',unread:false},{id:'later',unread:false}]});
  expect((await page()).items).toEqual(expect.arrayContaining([expect.objectContaining({id:'a',has_unread_addenda:false})]));
  await request('/items/a/read','DELETE');
  expect(await (await request('/items/a')).json()).toMatchObject({read_at:null,addenda:[{unread:false},{unread:false}]});
  expect((await request('/items/missing/read','POST')).status).toBe(404);
});

it('marks all previously displayed addenda and leaves later arrivals unread', async () => {
  await insert('a');
  await env.DB.batch(Array.from({length: 102}, (_, i) => env.DB.prepare('INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES(?,?,?,?,?)').bind(`a${String(i).padStart(3,'0')}`,'a','text','https://example.com',i)));
  const data = await (await request('/items/a')).json() as {addenda: {id:string}[]; addenda_watermark: unknown};
  expect(data.addenda).toHaveLength(102); expect(data.addenda[0].id).toBe('a000');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('new','a','text','https://example.com',103),('a050extra','a','text','https://example.com',50)").run();
  expect((await request('/items/a/read','POST',{watermark:data.addenda_watermark})).status).toBe(200);
  expect((await env.DB.prepare("SELECT id FROM item_addenda WHERE read_at IS NULL ORDER BY id").all()).results).toEqual([{id:'a050extra'},{id:'new'}]);
  await request('/items/a/read','POST');
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_addenda WHERE read_at IS NULL').first('n')).toBe(2);
  expect((await request('/items/a/read','POST',{watermark:{from:[0,'a'],to:['bad','b']}})).status).toBe(400);
});


it('exports all addenda for each paginated item', async () => {
  await insert('a');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,author,created_at) VALUES('x','a','extra','https://e.test','author',1)").run();
  const data = await (await request('/export')).json() as {items: {id:string; addenda:unknown[]}[]};
  expect(data.items.find(i => i.id === 'a')?.addenda).toMatchObject([{text:'extra',source_url:'https://e.test',author:'author',created_at:1}]);
});
it('searches long and short terms in addenda', async () => {
  await insert('a');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('x','a','zebracorn 猫犬','https://e.test',1)").run();
  for (const q of ['zebracorn','猫犬','zebracorn 猫犬']) expect((await page('/items?q='+encodeURIComponent(q))).items.map(i=>i.id)).toEqual(['a']);
});
it('keeps an item unread if an addendum arrives after its displayed watermark', async () => {
  await insert('a');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('old','a','old','https://e.test',1)").run();
  const data = await (await request('/items/a')).json() as {addenda_watermark:unknown};
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('new','a','new','https://e.test',2)").run();
  expect((await request('/items/a/read','POST',{watermark:data.addenda_watermark})).status).toBe(200);
  expect((await page('/items?filter=unread')).items.map(i=>i.id)).toContain('a');
  expect((await env.DB.prepare("SELECT id FROM item_addenda WHERE read_at IS NULL").all()).results).toEqual([{id:'new'}]);
});

it('search index follows addendum edits, moves and deletion', async () => {
  await insert('a'); await insert('b');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('x','a','uniqueword','https://e.test',1)").run();
  expect((await page('/items?q=uniqueword')).items.map(i=>i.id)).toEqual(['a']);
  await env.DB.prepare("UPDATE item_addenda SET item_id='b', text='differentword' WHERE id='x'").run();
  expect((await page('/items?q=uniqueword')).items).toEqual([]);
  expect((await page('/items?q=differentword')).items.map(i=>i.id)).toEqual(['b']);
  await env.DB.prepare("DELETE FROM item_addenda WHERE id='x'").run();
  expect((await page('/items?q=differentword')).items).toEqual([]);
});

it('exports every addendum across item pages within the D1 budget', async () => {
  await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<201)
    INSERT INTO items(id,url,canonical_url,kind,source,created_at) SELECT 'i'||x,'https://e.test/'||x,'https://e.test/'||x,'web','web',x FROM n`).run();
  await env.DB.batch(Array.from({length:101},(_,i)=>env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES(?,'i1','extra','https://e.test',?)").bind('a'+i,i)));
  const count=countingDb(env.DB);
  const first=await (await request('/export','GET',undefined,true,origin,undefined,count.db)).json() as {items:{id:string;addenda:unknown[]}[];next_cursor:string};
  expect(first.items).toHaveLength(200); expect(first.items.find(i=>i.id==='i1')?.addenda).toHaveLength(101);
  const second=await (await request('/export?cursor='+encodeURIComponent(first.next_cursor),'GET',undefined,true,origin,undefined,count.db)).json() as {items:unknown[]};
  expect(second.items).toHaveLength(1); expect(count.state.queries).toBe(5); expect(count.state.maxBinds).toBe(2);
});

it('keeps watermark reads within the D1 budget', async () => {
  await insert('a');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('x','a','extra','https://e.test',1)").run();
  const data=await (await request('/items/a')).json() as {addenda_watermark:unknown};
  const count=countingDb(env.DB);
  expect((await request('/items/a/read','POST',{watermark:data.addenda_watermark},true,origin,undefined,count.db)).status).toBe(200);
  expect(count.state.queries).toBe(2); expect(count.state.maxBinds).toBe(7);
});


it('reads all 100 addenda and clears unread', async () => {
  await insert('a');
  await env.DB.batch(Array.from({length:100},(_,i)=>env.DB.prepare('INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES(?,?,?,?,?)').bind(`a${i}`,'a','text','https://e.test',i)));
  const data=await (await request('/items/a')).json() as {addenda:{id:string}[]; addenda_watermark:unknown};
  expect(data.addenda).toHaveLength(100); expect(data.addenda[0].id).toBe('a0'); expect(data.addenda[99].id).toBe('a99');
  expect((await request('/items/a/read','POST',{watermark:data.addenda_watermark})).status).toBe(200);
  expect((await page()).items.find(i=>i.id==='a')).toMatchObject({read:true,has_unread_addenda:false});
});

describe('deleting every item in a list', () => {
  const createList = async (name: string) => (await (await request('/lists', 'POST', { name, icon: '📖', description: '' })).json() as { id: string }).id;
  const join = (list: string, item: string, addedAt = 100) => env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) VALUES(?,?,'user',?)").bind(list, item, addedAt).run();
  const itemIds = async () => (await env.DB.prepare('SELECT id FROM items ORDER BY id').all<{ id: string }>()).results.map(row => row.id);
  const remove = (list: string, body: unknown, db?: D1Database) => request(`/lists/${list}/delete-items`, 'POST', body, true, origin, undefined, db);

  it('deletes the list items everywhere, keeping other items and the list itself', async () => {
    await insert('a'); await insert('b'); await insert('c');
    const list = await createList('消す'), other = await createList('残す');
    await join(list, 'a'); await join(list, 'b'); await join(other, 'b'); await join(other, 'c');
    await request('/items/c/classification', 'PUT', { tags: ['残る'], list_ids: [other] });
    await env.DB.prepare("INSERT INTO tags(id,name) VALUES('t','t')").run();
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('b','t')").run();
    const response = await remove(list, { expected_count: 2 });
    expect(response.status).toBe(200);
    const result = await response.json() as { deleted_ids: string[]; deleted_items: number };
    expect(result.deleted_ids.sort()).toEqual(['a', 'b']); expect(result.deleted_items).toBe(2);
    expect(await itemIds()).toEqual(['c']);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM item_tags WHERE tag_id='t'").first('n')).toBe(0);
    expect(await (await request('/lists')).json()).toMatchObject([{ id: list, count: 0 }, { id: other, count: 1 }]);
  });
  it('deletes nothing when the count differs from the confirmed one', async () => {
    await insert('a'); await insert('b');
    const list = await createList('変化'); await join(list, 'a'); await join(list, 'b');
    for (const expected_count of [0, 1, 3]) {
      const response = await remove(list, { expected_count });
      expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'list_changed' });
    }
    expect(await itemIds()).toEqual(['a', 'b']);
  });
  it('deletes nothing, not just the old items, when an item joined after confirmation', async () => {
    await insert('a'); await insert('late');
    const list = await createList('追加'); await join(list, 'a');
    await join(list, 'late', 1); // e.g. a merge carrying an old added_at
    const response = await remove(list, { expected_count: 1 });
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'list_changed' });
    expect(await itemIds()).toEqual(['a', 'late']);
  });
  it('rejects a missing list and invalid bodies, and requires session and Origin', async () => {
    await insert('a'); const list = await createList('検証'); await join(list, 'a');
    const missing = await remove('missing', { expected_count: 0 });
    expect(missing.status).toBe(404); expect(await missing.json()).toEqual({ error: 'not_found' });
    for (const body of [{}, null, [], { expected_count: -1 }, { expected_count: 1.5 }, { expected_count: '1' }, { expected_count: 2 ** 53 }, { expected_count: 1, extra: true }]) {
      const response = await remove(list, body);
      expect(response.status, JSON.stringify(body)).toBe(400); expect(await response.json()).toEqual({ error: 'invalid_request' });
    }
    expect((await request(`/lists/${list}/delete-items`, 'POST', { expected_count: 1 }, false)).status).toBe(401);
    expect((await request(`/lists/${list}/delete-items`, 'POST', { expected_count: 1 }, true, 'https://evil.example')).status).toBe(403);
    expect(await itemIds()).toEqual(['a']); expect(jobs.send).not.toHaveBeenCalled();
  });
  it('succeeds with nothing to delete on an empty list', async () => {
    await insert('a'); const list = await createList('空');
    const response = await remove(list, { expected_count: 0 });
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ deleted_ids: [], deleted_items: 0 });
    expect(await itemIds()).toEqual(['a']);
  });
  it('uses the same number of D1 queries for any list size', async () => {
    const run = async (size: number) => {
      const list = await createList('件数' + size);
      await env.DB.batch(Array.from({ length: size }, (_, i) => env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES(?1,'https://e.test/'||?1,'https://e.test/'||?1,'web','web',1)").bind(`${size}-${i}`)));
      await env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) SELECT ?,id,'user',1 FROM items WHERE id LIKE ?").bind(list, `${size}-%`).run();
      const count = countingDb(env.DB);
      expect(await (await remove(list, { expected_count: size }, count.db)).json()).toMatchObject({ deleted_items: size });
      return count.state;
    };
    const small = await run(1), large = await run(150);
    expect(large.queries).toBe(small.queries);
    // Session read and the guarded delete.
    expect(large.queries).toBeLessThanOrEqual(4); expect(large.maxBinds).toBeLessThanOrEqual(2);
  });
});

describe('Web recommendations', () => {
  it('requires login and returns empty results without candidates', async () => {
    for (const path of ['/items/missing/related', '/resurface']) {
      expect((await request(path, 'GET', undefined, false)).status).toBe(401);
    }
    await insert('untagged');
    for (const id of ['missing', 'untagged']) {
      const response = await request('/items/' + id + '/related');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ items: [] });
    }
    expect(await (await request('/resurface')).json()).toMatchObject({ item: null });
  });

  async function seedTags(tags: Record<string, string>) {
    await env.DB.prepare(`WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<100)
      INSERT INTO items(id,url,canonical_url,kind,source,created_at)
      SELECT printf('%03d',n),'https://example.org/'||n,'https://example.org/'||n,'web','web',n FROM nums`).run();
    for (const [name, condition] of Object.entries(tags)) {
      await env.DB.prepare('INSERT INTO tags(id,name) VALUES(?,?)').bind(name, name).run();
      await env.DB.prepare(`INSERT INTO item_tags(item_id,tag_id) SELECT id,? FROM items WHERE ${condition}`).bind(name).run();
    }
  }

  it('ranks rare tags first, limits to three and breaks ties by time then id in one linear query', async () => {
    await seedTags({ all: '1', tenth: 'created_at<=10', rare: 'created_at<=2' });
    await env.DB.prepare("UPDATE items SET created_at=20 WHERE id IN ('006','007')").run();
    const count = countingDb(env.DB);
    const result = await relatedItems(count.db, '001');
    expect(result.items).toMatchObject([{ id: '002' }, { id: '007' }, { id: '006' }]);
    expect(count.state.queries).toBe(1);
    expect(count.state.rowsRead).toBeGreaterThan(0);
    expect(count.state.rowsRead).toBeLessThan(3000);
  });

  it('combines two broad tags but excludes single broad matches and self', async () => {
    await seedTags({ a: 'created_at<=25', b: 'created_at<=2 OR created_at BETWEEN 26 AND 48' });
    expect((await page('/items/001/related')).items.map(item => item.id)).toEqual(['002']);
  });

  const day = 86_400_000, now = Date.parse('2026-12-25T15:00:00Z');
  async function candidate(id: string, age: number, read: number | null = null) {
    await insert(id, now - age);
    await env.DB.prepare("UPDATE items SET status='done',read_at=? WHERE id=?").bind(read, id).run();
  }
  it('prefers unread, includes exact cutoffs, skips pending and uses the JST date', async () => {
    await insert('pending');
    await candidate('unread', 14 * day);
    await candidate('read', 40 * day, now - 30 * day);
    expect(await resurface(env.DB, now - 1)).toEqual({ day: '2026-12-25', item: null });
    const count = countingDb(env.DB);
    expect(await resurface(count.db, now)).toMatchObject({ day: '2026-12-26', item: { id: 'unread' } });
    expect(count.state.queries).toBe(1);
    await env.DB.prepare("UPDATE items SET read_at=? WHERE id='unread'").bind(now).run();
    expect(await resurface(env.DB, now)).toMatchObject({ item: { id: 'read' } });
  });

  it('uses the first id past the pivot, stays stable and wraps around', async () => {
    for (const id of ['00000001','00000002','00000003','ffffffff']) await candidate(id, 20 * day);
    const pick = () => resurface(env.DB, now);
    expect(await pick()).toMatchObject({ item: { id: 'ffffffff' } });
    await env.DB.prepare("UPDATE items SET read_at=? WHERE id='00000002'").bind(now).run();
    expect(await pick()).toMatchObject({ item: { id: 'ffffffff' } });
    await env.DB.prepare("DELETE FROM items WHERE id='00000003'").run();
    expect(await pick()).toMatchObject({ item: { id: 'ffffffff' } });
    await env.DB.prepare("DELETE FROM items WHERE id='ffffffff'").run();
    expect(await pick()).toMatchObject({ item: { id: '00000001' } });
  });
});

it('archives atomically and keeps archived items accessible outside home', async () => {
  await insert('a', 1, 'archiveword');
  await env.DB.prepare("UPDATE items SET status='done',favorited_at=2").run();
  await env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('l','test',100)").run();
  await request('/items/a/classification', 'PUT', { tags: ['test'], list_ids: ['l'] });
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('x','a','text','https://example.com',1)").run();
  const archive = (body: unknown) => request('/items/a/archive', 'PUT', body);
  for (const body of [{}, { archived: 1 }, { archived: true, extra: true }, { archived: true, restore_unread: true }, { archived: false, restore_unread: null }]) {
    const response = await archive(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_archive' });
  }
  for (const archived of [true, false]) expect((await request('/items/missing/archive', 'PUT', { archived })).status).toBe(404);
  const state = await (await archive({ archived: true })).json() as { archived_at: number; read_at: number };
  expect(state).toMatchObject({ archived: true, read: true, archived_at: expect.any(Number), read_at: expect.any(Number) });
  expect(await (await archive({ archived: true })).json()).toEqual(state);
  expect(await env.DB.prepare('SELECT read_at FROM item_addenda').first('read_at')).toBe(state.read_at);
  expect(await (await request('/items/a')).json()).toMatchObject({ archived_at: state.archived_at });
  expect(await (await request('/export')).json()).toMatchObject({ items: [{ archived_at: state.archived_at }] });
  await request('/items/a/read', 'DELETE');
  expect(await (await request('/resurface')).json()).toMatchObject({ item: null });
  for (const suffix of ['', '?filter=unread', '?q=%20']) expect((await page('/items' + suffix)).items).toEqual([]);
  await env.DB.prepare("UPDATE items SET status='failed'").run();
  for (const query of ['filter=favorites', 'tag=test', 'list=l', 'q=archiveword', 'status=failed'])
    expect((await page('/items?' + query)).items).toMatchObject([{ id: 'a', archived: true }]);
  expect(await (await archive({ archived: false })).json()).toMatchObject({ archived: false, archived_at: null, read: false, read_at: null });
  expect((await page('/items?filter=unread')).items).toMatchObject([{ id: 'a', archived: false }]);
});

it('reports malformed archive JSON through the common handler', async () => {
  const response = await app.request(origin + '/api/items/a/archive', {
    method: 'PUT', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{',
  }, { ...env, JOBS: jobs, APP_ORIGIN: origin }, createExecutionContext());
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_json' });
});

it('undo restores only addenda marked read by archiving', async () => {
  await insert('a');
  await env.DB.prepare(`INSERT INTO item_addenda(id,item_id,text,source_url,created_at,read_at) VALUES
    ('x','a','new','https://example.com/x',2,NULL),('y','a','old','https://example.com/y',1,3)`).run();
  const archive = (body: unknown) => request('/items/a/archive', 'PUT', body);
  expect(await (await archive({ archived: true })).json()).toMatchObject({ read: true, has_unread_addenda: false });
  const restore = () => archive({ archived: false, restore_unread: true });
  for (let i = 0; i < 2; i++) {
    expect(await (await restore()).json()).toEqual({ ok: true, archived: false, archived_at: null, read: false, read_at: null, has_unread_addenda: true });
    expect(await env.DB.prepare('SELECT archived_at,read_at FROM items WHERE id=?').bind('a').first()).toEqual({ archived_at: null, read_at: null });
    expect(await env.DB.prepare('SELECT read_at FROM item_addenda ORDER BY id').raw()).toEqual([[null], [3]]);
  }
});
