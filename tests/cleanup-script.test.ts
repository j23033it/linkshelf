import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { inlineSql, planItemCleanup, planTagCleanup, preflightStatements, renderCleanupSql, type ItemRow } from '../migration/cleanup-plan';

// D1's exec in the Workers pool rejects multi-line statements, so collapse the
// generated file the same way the old tests did before executing it.
const singleLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const statementCount = (sql: string) => sql.split(/;\n/).filter(part => part.trim()).length;

const tags = [
  { id: 'slug', name: 'claude-code', name_key: null },
  { id: 'display', name: 'Claude Code', name_key: null },
  { id: 'other', name: 'Other', name_key: null },
];
const counts = new Map([['slug', 2], ['display', 1], ['other', 1]]);

const itemRow = (id: string, created: number, status: string, canonical: string, tagsManual = 0,
  dedupe: string | null = 'web:a'): ItemRow => ({
  id, dedupe_key: dedupe, status, created_at: created, canonical_url: canonical,
  favorited_at: null, read_at: null, tags_manual: tagsManual, lists_manual: 0,
  ai_claim_id: null, fetch_status: 'done', error: null,
});

describe('one-time cleanup plan', () => {
  it('merges tag groups without creating an alias that shadows a surviving key', async () => {
    await env.DB.prepare(`INSERT INTO tags(id,name,name_key) VALUES
      ('slug','claude-code',NULL),('display','Claude Code',NULL),('other','Other',NULL)`).run();
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES
      ('i1','https://e/1','https://e/1','web','web',0),('i2','https://e/2','https://e/2','web','web',0),
      ('i3','https://e/3','https://e/3','web','web',0)`).run();
    await env.DB.prepare(`INSERT INTO item_tags(item_id,tag_id) VALUES('i1','slug'),('i2','slug'),('i3','display')`).run();
    await env.DB.prepare(`INSERT INTO tag_aliases(alias_key,tag_id) VALUES('x','slug'),('other','other')`).run();
    const plan = planTagCleanup(tags,
      [{ alias_key: 'x', tag_id: 'slug' }, { alias_key: 'other', tag_id: 'other' }], counts);
    expect(plan.stats).toEqual({ groups: 1, merged: 1, keys_set: 2, aliases_deleted: 1 });
    const aliasBinds = plan.statements.filter(statement => statement.sql.includes('tag_aliases')).flatMap(statement => statement.binds);
    expect(aliasBinds).not.toContain('other');
    const sql = renderCleanupSql(plan.statements);
    expect(statementCount(sql)).toBe(plan.statements.length);
    await env.DB.exec(singleLine(sql));
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY id').all()).results).toEqual([
      { id: 'display', name: 'Claude Code', name_key: 'claudecode' },
      { id: 'other', name: 'Other', name_key: 'other' },
    ]);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags ORDER BY item_id').all()).results)
      .toEqual([{ item_id: 'i1', tag_id: 'display' }, { item_id: 'i2', tag_id: 'display' }, { item_id: 'i3', tag_id: 'display' }]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases').all()).results)
      .toEqual([{ alias_key: 'x', tag_id: 'display' }]);
  });

  it('plans duplicate item merges with the shared Worker SQL and skips blocked groups', async () => {
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES
      ('keep','https://a/','https://a/','web','web',10,'done','done','web:a'),
      ('lose','https://b/','https://b/','web','web',20,'pending','done','web:a'),
      ('busy1','https://c/','https://c/','web','web',30,'pending','done','web:c'),
      ('busy2','https://d/','https://d/','web','web',40,'pending','done','web:c')`).run();
    await env.DB.prepare("UPDATE items SET ai_claim_id='claim' WHERE id IN ('busy1','busy2')").run();
    const row = (id: string, key: string, status: string, created: number): ItemRow => ({
      id, dedupe_key: key, status, created_at: created, canonical_url: `https://${id === 'keep' ? 'a' : id}/`,
      favorited_at: null, read_at: null, tags_manual: 0, lists_manual: 0, ai_claim_id: null, fetch_status: 'done', error: null,
    });
    const busy = (id: string, created: number): ItemRow => ({ ...row(id, 'web:c', 'pending', created), ai_claim_id: 'claim' });
    const plan = planItemCleanup([row('keep', 'web:a', 'done', 10), row('lose', 'web:a', 'pending', 20),
      busy('busy1', 30), busy('busy2', 40)], [], [], 1000);
    expect(plan.stats).toEqual({ groups: 2, merged: 1, skipped: 1, too_large: 0 });
    const sql = renderCleanupSql(plan.statements);
    expect(statementCount(sql)).toBe(plan.statements.length);
    await env.DB.exec(singleLine(sql));
    expect((await env.DB.prepare('SELECT id,status FROM items ORDER BY id').all()).results)
      .toEqual([{ id: 'busy1', status: 'pending' }, { id: 'busy2', status: 'pending' }, { id: 'keep', status: 'done' }]);
    expect((await env.DB.prepare('SELECT target_id FROM item_redirects').all()).results).toEqual([{ target_id: 'keep' }]);
  });

  it('renders a tag merge and an item merge into one executable file', async () => {
    await env.DB.prepare(`INSERT INTO tags(id,name,name_key) VALUES
      ('slug','claude-code',NULL),('display','Claude Code',NULL),('other','Other',NULL)`).run();
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,tags_manual) VALUES
      ('t1','https://e/1','https://e/1','web','web',0,'done','done',0),
      ('t2','https://e/2','https://e/2','web','web',0,'done','done',0),
      ('t3','https://e/3','https://e/3','web','web',0,'done','done',0),
      ('keep','https://a/','https://a/','web','web',10,'done','done',0),
      ('lose','https://b/','https://b/','web','web',20,'pending','done',1)`).run();
    await env.DB.prepare(`INSERT INTO item_tags(item_id,tag_id) VALUES
      ('t1','slug'),('t2','slug'),('t3','display'),('lose','other')`).run();
    await env.DB.prepare(`INSERT INTO tag_aliases(alias_key,tag_id) VALUES('cc','slug')`).run();

    const tagPlan = planTagCleanup(tags, [{ alias_key: 'cc', tag_id: 'slug' }], counts);
    const itemPlan = planItemCleanup([
      itemRow('keep', 10, 'done', 'https://a/'),
      itemRow('lose', 20, 'pending', 'https://b/', 1),
    ], [], [], 1000);
    const statements = [...tagPlan.statements, ...itemPlan.statements];
    const sql = renderCleanupSql(statements);

    // Guards the bug where joining statement objects wrote "[object Object]".
    expect(sql).not.toContain('[object Object]');
    expect(sql).not.toContain('?');
    expect(statementCount(sql)).toBe(statements.length);

    await env.DB.exec(singleLine(sql));
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY id').all()).results).toEqual([
      { id: 'display', name: 'Claude Code', name_key: 'claudecode' },
      { id: 'other', name: 'Other', name_key: 'other' },
    ]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases').all()).results)
      .toEqual([{ alias_key: 'cc', tag_id: 'display' }]);
    expect((await env.DB.prepare("SELECT item_id,tag_id FROM item_tags WHERE tag_id='other'").all()).results)
      .toEqual([{ item_id: 'keep', tag_id: 'other' }]);
    expect((await env.DB.prepare("SELECT id FROM items WHERE id IN ('keep','lose')").all()).results)
      .toEqual([{ id: 'keep' }]);
    expect((await env.DB.prepare('SELECT id,target_id FROM item_redirects').all()).results)
      .toEqual([{ id: 'lose', target_id: 'keep' }]);
  });

  it('aborts the whole file when a tag changed after the cleanup snapshot', async () => {
    await env.DB.prepare(`INSERT INTO tags(id,name,name_key) VALUES
      ('slug','claude-code',NULL),('display','Claude Code',NULL),('other','Other',NULL)`).run();
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES
      ('i1','https://e/1','https://e/1','web','web',0),('i2','https://e/2','https://e/2','web','web',0),
      ('i3','https://e/3','https://e/3','web','web',0)`).run();
    await env.DB.prepare(`INSERT INTO item_tags(item_id,tag_id) VALUES('i1','slug'),('i2','slug'),('i3','display')`).run();
    const plan = planTagCleanup(tags, [], counts);
    const sql = singleLine(renderCleanupSql([...preflightStatements({ tags, aliases: [], items: [] }), ...plan.statements]));
    // A rename between the snapshot read and file execution makes the plan stale.
    await env.DB.prepare("UPDATE tags SET name='Claude' WHERE id='display'").run();
    const tagsBefore = (await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY id').all()).results;
    const membersBefore = (await env.DB.prepare('SELECT item_id,tag_id FROM item_tags ORDER BY item_id').all()).results;
    await expect(env.DB.exec(sql)).rejects.toThrow();
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY id').all()).results).toEqual(tagsBefore);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags ORDER BY item_id').all()).results).toEqual(membersBefore);
    // The same file succeeds once the snapshot matches again; the guard table
    // left behind by the aborted run is dropped first.
    await env.DB.prepare("UPDATE tags SET name='Claude Code' WHERE id='display'").run();
    await env.DB.exec(sql);
    expect((await env.DB.prepare('SELECT id,name_key FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'display', name_key: 'claudecode' }, { id: 'other', name_key: 'other' }]);
  });

  it('merges transitive key and post relations into one keeper', async () => {
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES
      ('a','https://a/','https://a/','web','web',10,'done','done','web:a'),
      ('b','https://b/','https://b/','web','web',20,'pending','done','web:a'),
      ('c','https://c/','https://c/','web','web',30,'pending','done','web:c')`).run();
    await env.DB.prepare(`INSERT INTO item_posts(post_id,item_id) VALUES('p','b'),('p','c')`).run();
    const rows = [itemRow('a', 10, 'done', 'https://a/'), itemRow('b', 20, 'pending', 'https://b/'),
      itemRow('c', 30, 'pending', 'https://c/', 0, 'web:c')];
    const plan = planItemCleanup([rows[0], rows[1]],
      [{ post_id: 'p', item_id: 'b' }, { post_id: 'p', item_id: 'c' }], [rows[1], rows[2]], 1000);
    expect(plan.stats).toEqual({ groups: 1, merged: 1, skipped: 0, too_large: 0 });
    await env.DB.exec(singleLine(renderCleanupSql(plan.statements)));
    expect((await env.DB.prepare('SELECT id FROM items').all()).results).toEqual([{ id: 'a' }]);
    expect((await env.DB.prepare('SELECT post_id,item_id FROM item_posts').all()).results)
      .toEqual([{ post_id: 'p', item_id: 'a' }]);
    expect((await env.DB.prepare('SELECT id,target_id FROM item_redirects ORDER BY id').all()).results)
      .toEqual([{ id: 'b', target_id: 'a' }, { id: 'c', target_id: 'a' }]);
  });

  it('aborts when a loser creation time changed after planning', async () => {
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES
      ('keep','https://a/','https://a/','web','web',10,'done','done','web:a'),
      ('lose','https://b/','https://b/','web','web',20,'pending','done','web:a')`).run();
    const rows = [itemRow('keep', 10, 'done', 'https://a/'), itemRow('lose', 20, 'pending', 'https://b/')];
    const plan = planItemCleanup(rows, [], [], 1000);
    const sql = singleLine(renderCleanupSql([...preflightStatements({ tags: [], aliases: [], items: plan.touched }), ...plan.statements]));
    await env.DB.prepare("UPDATE items SET created_at=1 WHERE id='lose'").run();
    const before = (await env.DB.prepare('SELECT * FROM items ORDER BY id').all()).results;
    await expect(env.DB.exec(sql)).rejects.toThrow();
    expect((await env.DB.prepare('SELECT * FROM items ORDER BY id').all()).results).toEqual(before);
  });

  it('skips oversized components and rejects oversized rendered statements', () => {
    const rows = Array.from({ length: 500 }, (_, i) => itemRow(String(i), i, 'done', 'https://example.com/'));
    const plan = planItemCleanup(rows, [], [], 0);
    expect(plan.stats).toEqual({ groups: 1, merged: 0, skipped: 1, too_large: 1 });
    expect(plan.statements).toHaveLength(0);
    expect(() => renderCleanupSql([{ sql: 'SELECT ?', binds: ['あ'.repeat(30000)] }])).toThrow('sql_statement_too_large');
  });

  it('plans an independent pair alongside an oversized component', () => {
    const rows = Array.from({ length: 51 }, (_, i) => itemRow(String(i), i, 'done', 'https://example.com/'));
    const pair = [itemRow('a', 100, 'done', 'https://pair.example/', 0, 'pair'), itemRow('b', 101, 'done', 'https://pair.example/', 0, 'pair')];
    const plan = planItemCleanup([...rows, ...pair], [], [], 0);
    expect(plan.stats).toEqual({ groups: 2, merged: 1, skipped: 1, too_large: 1 });
    expect(plan.touched.map(row => row.id).sort()).toEqual(['a', 'b']);
  });

  it('escapes inlined values and rejects a bind mismatch', () => {
    expect(inlineSql({ sql: 'SELECT ?', binds: ["a'; DROP TABLE tags; --"] })).toBe("SELECT 'a''; DROP TABLE tags; --'");
    expect(renderCleanupSql([{ sql: 'SELECT ?', binds: ["https://e/?q=1"] }])).toBe("SELECT 'https://e/?q=1';\n");
    expect(() => inlineSql({ sql: 'SELECT ?', binds: ['\0'] })).toThrow('invalid_sql_nul');
    expect(() => inlineSql({ sql: 'SELECT ?', binds: [] })).toThrow('sql_bind_mismatch');
    expect(() => inlineSql({ sql: 'SELECT 1', binds: [1] })).toThrow('sql_bind_mismatch');
    expect(() => renderCleanupSql([{ sql: 'SELECT ?', binds: [] }])).toThrow('sql_bind_mismatch');
    expect(() => renderCleanupSql([{ sql: 'SELECT ?', binds: [1, 2] }])).toThrow('sql_bind_mismatch');
  });
});
