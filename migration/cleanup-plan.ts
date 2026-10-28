// Pure planning for the one-time cleanup script. No wrangler, filesystem or
// network access lives here, so the generated statements can be unit tested.
import { pickTagName, tagKey, type TagNameRow } from '../src/shared/tag.ts';
import { buildMergeStatements, MAX_MERGE_COMPONENT, mergeBlocked, mergeGroupIds, pickKeeper, type MergeItemRow, type SqlStatement } from '../src/shared/merge.ts';
import { dedupeKey } from '../src/shared/url.ts';
import { sqlValue } from './sql.ts';

export type AliasRow = { alias_key: string; tag_id: string };
export type ItemRow = MergeItemRow & { dedupe_key: string | null };
export type PostMember = { post_id: string; item_id: string };

// Walk the SQL and only touch "?" outside string literals, quoted identifiers
// and comments. Inlined values may themselves contain "?" (query strings), so a
// plain regex replacement would mis-bind them.
function mapPlaceholders(sql: string, replace: () => string): string {
  let out = '', i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const start = i++;
      while (i < sql.length) {
        if (sql[i] !== ch) { i++; continue; }
        if (sql[i + 1] === ch) { i += 2; continue; }
        i++;
        break;
      }
      out += sql.slice(start, i);
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop); i = stop;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      out += sql.slice(i, stop); i = stop;
      continue;
    }
    out += ch === '?' ? replace() : ch;
    i++;
  }
  return out;
}

function countPlaceholders(sql: string): number {
  let count = 0;
  mapPlaceholders(sql, () => { count++; return '?'; });
  return count;
}

// Inline every bound value as a SQL literal. The number of real placeholders
// must match the binds exactly; anything else is a planning bug.
export function inlineSql(statement: SqlStatement): string {
  let index = 0;
  const sql = mapPlaceholders(statement.sql, () => {
    if (index >= statement.binds.length) throw new Error('sql_bind_mismatch');
    return sqlValue(statement.binds[index++]);
  });
  if (index !== statement.binds.length) throw new Error('sql_bind_mismatch');
  return sql;
}

export const MAX_RENDERED_STATEMENT_BYTES = 90_000;

// Render every planned statement as literal SQL for a single D1 file. A "?"
// left outside a literal would reach D1 as a bind parameter the file cannot
// supply, so reject it instead of writing a silently broken file. A statement
// above the byte ceiling would also be rejected by D1, so fail before writing.
export function renderCleanupSql(statements: SqlStatement[]): string {
  if (!statements.length) return '';
  const encoder = new TextEncoder();
  const parts = statements.map(statement => {
    const sql = inlineSql(statement).trim().replace(/;+$/, '');
    if (countPlaceholders(sql) !== 0) throw new Error('sql_placeholder_remaining');
    if (encoder.encode(sql).length > MAX_RENDERED_STATEMENT_BYTES) throw new Error('sql_statement_too_large');
    return sql;
  });
  return parts.join(';\n') + ';\n';
}

export type TagCleanupStats = { groups: number; merged: number; keys_set: number; aliases_deleted: number };

// Group every tag by canonical key, keep the best display name, move assignments
// and aliases to the survivor, delete the rest, then fill every NULL key.
export function planTagCleanup(tags: TagNameRow[], aliases: AliasRow[], counts: Map<string, number>) {
  const keyed = tags.map(tag => ({ ...tag, key: tag.name_key ?? tagKey(tag.name) }));
  const byKey = new Map<string, typeof keyed>(), aliasesByTag = new Map<string, string[]>();
  for (const tag of keyed) byKey.set(tag.key, [...(byKey.get(tag.key) ?? []), tag]);
  for (const alias of aliases) aliasesByTag.set(alias.tag_id, [...(aliasesByTag.get(alias.tag_id) ?? []), alias.alias_key]);
  const survivors: typeof keyed = [], losers: { tag: (typeof keyed)[number]; survivor: (typeof keyed)[number] }[] = [];
  let groups = 0;
  for (const group of byKey.values()) {
    if (group.length === 1) { survivors.push(group[0]); continue; }
    groups++;
    const winner = pickTagName(group, counts);
    survivors.push(winner);
    for (const tag of group) if (tag.id !== winner.id) losers.push({ tag, survivor: winner });
  }
  const survivingKeys = new Set(survivors.map(tag => tag.key).filter(Boolean));
  const statements: SqlStatement[] = [];
  // An alias must never shadow a surviving tag's own key.
  const collisions = aliases.filter(alias => survivingKeys.has(alias.alias_key)).map(alias => alias.alias_key);
  if (collisions.length) {
    statements.push({ sql: 'DELETE FROM tag_aliases WHERE alias_key IN (SELECT value FROM json_each(?))',
      binds: [JSON.stringify([...new Set(collisions)])] });
  }
  for (const { tag, survivor } of losers) {
    for (const alias of aliasesByTag.get(tag.id) ?? []) {
      if (survivingKeys.has(alias)) continue;
      statements.push({ sql: 'INSERT OR REPLACE INTO tag_aliases(alias_key,tag_id) VALUES(?,?)', binds: [alias, survivor.id] });
    }
    statements.push({ sql: 'INSERT OR IGNORE INTO item_tags(item_id,tag_id) SELECT item_id,? FROM item_tags WHERE tag_id=?',
      binds: [survivor.id, tag.id] });
    statements.push({ sql: 'DELETE FROM tags WHERE id=?', binds: [tag.id] });
  }
  let keysSet = 0;
  for (const survivor of survivors) {
    if (survivor.name_key !== null) continue;
    statements.push({ sql: `UPDATE tags SET name_key=? WHERE id=? AND name_key IS NULL
      AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=? AND id<>?)`,
    binds: [survivor.key, survivor.id, survivor.key, survivor.id] });
    keysSet++;
  }
  const stats: TagCleanupStats = { groups, merged: losers.length, keys_set: keysSet, aliases_deleted: collisions.length };
  return { statements, stats };
}

export type ItemCleanupStats = { groups: number; merged: number; skipped: number; too_large: number };

// Merge existing duplicate groups. Relations are unioned first: {A,B} sharing a
// key and {B,C} sharing a post become one component, so merging B into A never
// silently leaves C behind. Components whose items are claimed, fetching or
// still staged during an import are skipped and left to Cron's dedupeSweep.
export function planItemCleanup(keyItems: ItemRow[], postMembers: PostMember[], postItems: ItemRow[], now: number) {
  const byId = new Map([...keyItems, ...postItems].map(item => [item.id, item]));
  const keyGroups = new Map<string, string[]>();
  for (const item of keyItems) {
    if (!item.dedupe_key) continue;
    keyGroups.set(item.dedupe_key, [...(keyGroups.get(item.dedupe_key) ?? []), item.id]);
  }
  const posts = new Map<string, string[]>();
  for (const member of postMembers) posts.set(member.post_id, [...(posts.get(member.post_id) ?? []), member.item_id]);
  const minCreated = (ids: string[]) => Math.min(...ids.map(id => byId.get(id)?.created_at ?? Infinity));
  const components = mergeGroupIds([...keyGroups.values(), ...posts.values()])
    .sort((a, b) => minCreated(a) - minCreated(b) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const statements: SqlStatement[] = [], touched: ItemRow[] = [];
  let merged = 0, skipped = 0, tooLarge = 0;
  for (const groupIds of components) {
    const rows = groupIds.map(id => byId.get(id)).filter((row): row is ItemRow => !!row);
    // A component whose rows were not all read cannot be merged safely.
    if (rows.length < 2 || rows.length !== groupIds.length) { skipped++; continue; }
    // The id lists are inlined repeatedly; a large component would produce a
    // statement above D1's 100 KB ceiling. Report the size only.
    if (groupIds.length > MAX_MERGE_COMPONENT) { tooLarge++; skipped++; continue; }
    if (rows.some(mergeBlocked)) { skipped++; continue; }
    const keeper = pickKeeper(rows);
    statements.push(...buildMergeStatements(groupIds, rows, keeper, dedupeKey(keeper.canonical_url), now));
    touched.push(...rows);
    merged++;
  }
  const stats: ItemCleanupStats = { groups: components.length, merged, skipped, too_large: tooLarge };
  return { statements, stats, touched };
}

export type CleanupSnapshot = { tags: TagNameRow[]; aliases: AliasRow[]; items: ItemRow[] };
const PREFLIGHT_CHUNK = 100;

function chunks<T>(rows: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < rows.length; i += size) result.push(rows.slice(i, i + size));
  return result;
}

// The plan is computed from a snapshot. Right before the data statements run,
// verify that every row the plan touches still has the snapshot values. A
// mismatch violates the CHECK on cleanup_guard, which aborts the whole D1 file
// (D1 import rolls back on error). The transient table is dropped on success;
// the next run drops a stale one first if a previous attempt failed.
export function preflightStatements(snapshot: CleanupSnapshot): SqlStatement[] {
  const statements: SqlStatement[] = [
    { sql: 'DROP TABLE IF EXISTS cleanup_guard', binds: [] },
    { sql: 'CREATE TABLE cleanup_guard(snapshot_ok INTEGER NOT NULL CHECK(snapshot_ok=1))', binds: [] },
    { sql: `INSERT INTO cleanup_guard(snapshot_ok) SELECT CASE WHEN
      (SELECT COUNT(*) FROM tags)=? AND (SELECT COUNT(*) FROM tag_aliases)=? THEN 1 ELSE 0 END`,
      binds: [snapshot.tags.length, snapshot.aliases.length] },
  ];
  for (const chunk of chunks(snapshot.tags, PREFLIGHT_CHUNK)) statements.push({
    sql: `INSERT INTO cleanup_guard(snapshot_ok) SELECT CASE WHEN NOT EXISTS(
      SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(
        SELECT 1 FROM tags t WHERE t.id=json_extract(j.value,'$.id')
          AND t.name=json_extract(j.value,'$.name')
          AND t.name_key IS json_extract(j.value,'$.name_key'))) THEN 1 ELSE 0 END`,
    binds: [JSON.stringify(chunk.map(tag => ({ id: tag.id, name: tag.name, name_key: tag.name_key })))],
  });
  for (const chunk of chunks(snapshot.aliases, PREFLIGHT_CHUNK)) statements.push({
    sql: `INSERT INTO cleanup_guard(snapshot_ok) SELECT CASE WHEN NOT EXISTS(
      SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(
        SELECT 1 FROM tag_aliases a WHERE a.alias_key=json_extract(j.value,'$.alias_key')
          AND a.tag_id=json_extract(j.value,'$.tag_id'))) THEN 1 ELSE 0 END`,
    binds: [JSON.stringify(chunk)],
  });
  for (const chunk of chunks(snapshot.items, PREFLIGHT_CHUNK)) statements.push({
    sql: `INSERT INTO cleanup_guard(snapshot_ok) SELECT CASE WHEN NOT EXISTS(
      SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(
        SELECT 1 FROM items i WHERE i.id=json_extract(j.value,'$.id')
          AND i.status=json_extract(j.value,'$.status')
          AND i.created_at=json_extract(j.value,'$.created_at')
          AND i.error IS json_extract(j.value,'$.error')
          AND i.dedupe_key IS json_extract(j.value,'$.dedupe_key')
          AND i.ai_claim_id IS json_extract(j.value,'$.ai_claim_id')
          AND i.fetch_status=json_extract(j.value,'$.fetch_status'))) THEN 1 ELSE 0 END`,
    binds: [JSON.stringify(chunk.map(item => ({ id: item.id, status: item.status, created_at: item.created_at,
      error: item.error, dedupe_key: item.dedupe_key, ai_claim_id: item.ai_claim_id,
      fetch_status: item.fetch_status })))],
  });
  statements.push({ sql: 'DROP TABLE cleanup_guard', binds: [] });
  return statements;
}
