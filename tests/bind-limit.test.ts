import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { planTagApply } from '../src/server/tag-suggestions';

it.each([false, true])('applies 30 sources to target existing=%s within D1 bind limit', async existing => {
  const tags = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, name: `source${i}`, name_key: `source${i}` }));
  if (existing) tags.push({ id: 'target', name: 'target', name_key: 'target' });
  await env.DB.batch(tags.map(t => env.DB.prepare('INSERT INTO tags(id,name,name_key) VALUES(?,?,?)').bind(t.id,t.name,t.name_key)));
  const plan = planTagApply({ merges: [{ target_name: 'target', source_ids: tags.slice(0,30).map(t => t.id) }], renames: [] }, tags, []);
  for (const statement of plan.statements) expect(statement.binds.length).toBeLessThanOrEqual(100);
  const result = await env.DB.batch(plan.statements.map(s => env.DB.prepare(s.sql).bind(...s.binds)));
  expect(result[plan.checks.at(-1)!.index].results).toHaveLength(30);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM tags').first('n')).toBe(1);
});

import { mergeTagStatements, renameTagStatements, resolveTagNames } from '../src/server/tags';
import { buildMergeStatements, type MergeItemRow } from '../src/shared/merge';
import { countingDb } from './counting-db';

function assertBindLimit(statements: { binds: unknown[] }[]) {
  expect(statements.length).toBeGreaterThan(0);
  for (const statement of statements) expect(statement.binds.length).toBeLessThanOrEqual(100);
}

it('keeps all builders within the bind limit at their maximum inputs', async () => {
  const tags = Array.from({ length: 60 }, (_, i) => ({ id: `id${i}`, name: `name${i}`, name_key: `name${i}` }));
  assertBindLimit(mergeTagStatements(tags[0], tags[1]));
  assertBindLimit(renameTagStatements(tags[0], 'renamed', tags[1]));
  const merges = tags.slice(0,30).map((tag, i) => ({ target_name: tags[30+i].name, source_ids: [tag.id] }));
  assertBindLimit(planTagApply({ merges, renames: [] }, tags, []).statements);
  assertBindLimit(planTagApply({ merges: [{ target_name: "NAME30", source_ids: tags.slice(0, 30).map(t => t.id) }], renames: [] }, tags, []).statements);
  const renames = tags.slice(0,30).map((tag, i) => ({ tag_id: tag.id, name: `renamed${i}` }));
  assertBindLimit(planTagApply({ merges: [], renames }, tags, []).statements);
  const rows: MergeItemRow[] = Array.from({ length: 50 }, (_, i) => ({ id: `i${i}`, status: 'pending', created_at: i,
    canonical_url: `https://example.com/${i}`, favorited_at: null, archived_at: null, read_at: null, tags_manual: 0, lists_manual: 0,
    ai_claim_id: null, fetch_status: 'done', error: null }));
  const mergePlan = buildMergeStatements(rows.map(row => row.id), rows, rows[0], 'key', 0);
  assertBindLimit(mergePlan);
  expect(Math.max(...mergePlan.map(s => s.binds.length))).toBe(19);
  const counting = countingDb(env.DB);
  await resolveTagNames(counting.db, tags.map(t => t.name));
  expect(counting.state.maxBinds).toBeLessThanOrEqual(100);
});
it('uses at most seven binds for guarded absorption at maximum reference counts', async () => {
  const { applyAddendum } = await import('../src/server/ai/process');
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,dedupe_key) VALUES('t','https://e.test/t','https://e.test/t','web','web',1,'done','t')`).run();
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,dedupe_key,quote_target_id,ai_claim_id) VALUES('n','https://e.test/n','https://e.test/n','web','web',2,'processing','n','t','claim')`).run();
  const counting = countingDb(env.DB);
  expect(await applyAddendum(counting.db,'n','t','claim',{new_info:false,addendum:''})).toBe('done');
  expect(counting.state.maxBinds).toBe(7);
});

it('keeps detail and maximum-search list binds bounded with 100 addenda', async () => {
  const { detail, listItems } = await import('../src/server/library');
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('a','https://e.test/a','https://e.test/a','web','web',1)").run();
  await env.DB.batch(Array.from({length:100},(_,i)=>env.DB.prepare('INSERT INTO item_addenda(id,item_id,source_url,text,created_at) VALUES(?,?,?,?,?)').bind(`a${i}`,'a','https://e.test','text',i)));
  const count = countingDb(env.DB);
  await detail(count.db,'a',8000);
  await listItems(count.db,{q:Array(12).fill('a').join(' '),tag:'t',list:'l',cursor:btoa(JSON.stringify([1,'a']))});
  expect(count.state.maxBinds).toBe(76);
  expect(count.state.queries).toBe(3);
});
