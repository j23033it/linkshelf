import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

async function item(id: string, url: string, text: string) {
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,created_at)
    VALUES(?,?,?,'web','web',?,?)`).bind(id, url, url, text, Date.now()).run();
}
async function search(query: string) {
  return (await env.DB.prepare('SELECT rowid FROM items_fts WHERE items_fts MATCH ?').bind(query).all()).results;
}
describe('D1 migrations and FTS5', () => {
  it('creates the singleton settings and defaults', async () => {
    expect(await env.DB.prepare('SELECT id,daily_limit,cost_limit_1h,cost_limit_24h,ai_paused FROM settings').first())
      .toEqual({ id: 1, daily_limit: 100, cost_limit_1h: 0.5, cost_limit_24h: 2, ai_paused: 0 });
    await expect(env.DB.prepare('INSERT INTO settings(id) VALUES(2)').run()).rejects.toThrow();
  });
  it('supports Japanese trigram MATCH and LIKE; keeps insert/update/delete indexes in sync', async () => {
    await item('one', 'https://example.com/one', '東京都の図書館に行きました');
    expect(await search('図書館')).toHaveLength(1);
    // Trigram MATCH requires >= 3 characters. Short queries can use LIKE in stage 4.
    expect(await search('東京')).toHaveLength(0);
    expect((await env.DB.prepare("SELECT rowid FROM items_fts WHERE content_text LIKE '%東京%'").all()).results).toHaveLength(1);
    await env.DB.prepare('UPDATE items SET content_text = ?, quoted_content = ?, title_summary = ?, detail_summary = ?, source_title = ? WHERE id = ?')
      .bind('大阪府の美術館', '引用元の本文', '要約タイトル', '詳細の要約', '元ページのタイトル', 'one').run();
    expect(await search('図書館')).toHaveLength(0);
    for (const query of ['美術館', '引用元', '要約タイトル', '詳細の要約', '元ページ']) expect(await search(query)).toHaveLength(1);
    await env.DB.prepare('DELETE FROM items WHERE id = ?').bind('one').run();
    expect(await search('美術館')).toHaveLength(0);
  });
  it('enforces canonical uniqueness and cascades item/tag/list relationships', async () => {
    await item('one', 'https://example.com', 'test');
    await expect(item('two', 'https://example.com', 'duplicate')).rejects.toThrow();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tags(id,name) VALUES('t','tag')"),
      env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('l','list',0)"),
      env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('one','t')"),
      env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) VALUES('l','one','ai',0)"),
    ]);
    await env.DB.prepare("DELETE FROM lists WHERE id='l'").run();
    expect(await env.DB.prepare('SELECT * FROM list_items').first()).toBeNull();
    expect(await env.DB.prepare('SELECT * FROM items').first()).not.toBeNull();
    await env.DB.prepare("DELETE FROM items WHERE id='one'").run();
    expect(await env.DB.prepare('SELECT * FROM item_tags').first()).toBeNull();
    expect(await env.DB.prepare('SELECT * FROM tags').first()).not.toBeNull();
  });
  it('adds nullable read/favorite timestamps and partial list indexes', async () => {
    const columns = (await env.DB.prepare('PRAGMA table_info(items)').all()).results as { name: string; notnull: number; dflt_value: unknown }[];
    expect(columns.map(column => column.name)).toEqual(expect.arrayContaining(['read_at', 'favorited_at', 'archived_at']));
    for (const name of ['read_at', 'favorited_at', 'archived_at']) expect(columns.find(column => column.name === name)).toMatchObject({ notnull: 0, dflt_value: null });
    const indexes = (await env.DB.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='items'").all()).results as { name: string; sql: string }[];
    expect(indexes.find(index => index.name === 'items_home_created_at')?.sql).toContain('WHERE archived_at IS NULL');
    expect(indexes.find(index => index.name === 'items_home_unread_created_at')?.sql).toContain('WHERE archived_at IS NULL AND read_at IS NULL');
    expect(indexes.find(index => index.name === 'items_unread_created_at')?.sql).toContain('WHERE read_at IS NULL');
    expect(indexes.find(index => index.name === 'items_favorites_created_at')?.sql).toContain('WHERE favorited_at IS NOT NULL');
    await item('new', 'https://example.com/new', 'new bookmark');
    expect(await env.DB.prepare('SELECT read_at,favorited_at FROM items WHERE id=?').bind('new').first()).toEqual({ read_at: null, favorited_at: null });
  });
  it('retains usage counts and costs after deleting the associated item', async () => {
    await item('one', 'https://example.com', 'test');
    await env.DB.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at)
      VALUES('u1','one','test','test',100,20,0.25,0),('u2','one','test','test',200,40,0.5,1)`).run();
    const totals = () => env.DB.prepare('SELECT COUNT(*) AS count, SUM(estimated_cost) AS cost FROM ai_usage').first();
    expect(await totals()).toEqual({ count: 2, cost: 0.75 });
    await env.DB.prepare("DELETE FROM items WHERE id='one'").run();
    expect(await totals()).toEqual({ count: 2, cost: 0.75 });
    expect((await env.DB.prepare('SELECT item_id FROM ai_usage').all()).results).toEqual([{ item_id: null }, { item_id: null }]);
  });
});
