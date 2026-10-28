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
    canonical_url: `https://example.com/${i}`, favorited_at: null, read_at: null, tags_manual: 0, lists_manual: 0,
    ai_claim_id: null, fetch_status: 'done', error: null }));
  assertBindLimit(buildMergeStatements(rows.map(row => row.id), rows, rows[0], 'key', 0));
  const counting = countingDb(env.DB);
  await resolveTagNames(counting.db, tags.map(t => t.name));
  expect(counting.state.maxBinds).toBeLessThanOrEqual(100);
});
