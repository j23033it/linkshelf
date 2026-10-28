import { tagKey } from '../shared/tag';

export type TagRow = { id: string; name: string; name_key: string | null };
export type TagCount = TagRow & { count: number };
export type SqlStatement = { sql: string; binds: (string | number | null)[] };

// Two fixed queries, independent of the number of tags or names.
async function tagState(db: D1Database) {
  const [tags, aliases] = await Promise.all([
    db.prepare('SELECT id,name,name_key FROM tags').all<TagRow>(),
    db.prepare('SELECT alias_key,tag_id FROM tag_aliases').all<{ alias_key: string; tag_id: string }>(),
  ]);
  return { tags: tags.results, aliasIds: new Map(aliases.results.map(row => [row.alias_key, row.tag_id])) };
}

const canonicalKey = (tag: TagRow) => tag.name_key ?? tagKey(tag.name);

export async function findTagByName(db: D1Database, name: string): Promise<TagRow | null> {
  const key = tagKey(name), { tags, aliasIds } = await tagState(db);
  let keyed: TagRow | null = null;
  for (const tag of tags) {
    if (canonicalKey(tag) !== key) continue;
    if (tag.name_key !== null) return tag;
    keyed ??= tag;
  }
  return keyed ?? tags.find(tag => tag.id === aliasIds.get(key)) ?? null;
}

// Resolve names in order: existing name_key -> alias -> create. The final
// SELECT reuses a row another request inserted between the read and the write.
// The number of queries does not depend on the number of names.
export async function resolveTagNames(db: D1Database, names: string[]): Promise<TagRow[]> {
  const unique = [...new Set(names.map(name => name.normalize('NFKC').trim()).filter(Boolean))];
  if (!unique.length) return [];
  const { tags, aliasIds } = await tagState(db);
  const byId = new Map(tags.map(tag => [tag.id, tag])), byKey = new Map<string, TagRow>();
  for (const tag of tags) {
    const key = canonicalKey(tag), previous = byKey.get(key);
    if (!previous || (previous.name_key === null && tag.name_key !== null)) byKey.set(key, tag);
  }
  const resolved = new Map<string, TagRow>(), creates: TagRow[] = [], keyUpdates: TagRow[] = [];
  for (const name of unique) {
    const key = tagKey(name), keyed = byKey.get(key);
    const found = keyed ?? byId.get(aliasIds.get(key) ?? '');
    if (found) {
      resolved.set(key, found);
      if (keyed && found.name_key === null) keyUpdates.push({ ...found, name_key: key });
      continue;
    }
    const created = { id: crypto.randomUUID(), name, name_key: key };
    resolved.set(key, created); creates.push(created); byKey.set(key, created); byId.set(created.id, created);
  }
  if (creates.length || keyUpdates.length) {
    const statements = [
      ...keyUpdates.map(tag => db.prepare(`UPDATE tags SET name_key=? WHERE id=? AND name_key IS NULL
        AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=? AND id<>?)`).bind(tag.name_key, tag.id, tag.name_key, tag.id)),
      ...creates.map(tag => db.prepare(`INSERT INTO tags(id,name,name_key) SELECT ?,?,?
        WHERE NOT EXISTS(SELECT 1 FROM tags WHERE name_key=?)
        AND NOT EXISTS(SELECT 1 FROM tag_aliases WHERE alias_key=?)
        ON CONFLICT DO NOTHING`).bind(tag.id, tag.name, tag.name_key, tag.name_key, tag.name_key)),
    ];
    statements.push(db.prepare(`SELECT q.key,t.id,t.name,t.name_key FROM (
        SELECT name_key AS key,id,0 AS priority FROM tags WHERE name_key IS NOT NULL
        UNION ALL
        SELECT alias_key,tag_id,1 FROM tag_aliases
      ) q JOIN tags t ON t.id=q.id WHERE q.key IN (SELECT value FROM json_each(?)) ORDER BY q.priority DESC`)
      .bind(JSON.stringify([...resolved.keys()])));
    const rows = (await db.batch(statements)).at(-1)!.results as { key: string; id: string; name: string; name_key: string | null }[];
    const final = new Map(rows.map(row => [row.key, { id: row.id, name: row.name, name_key: row.name_key }]));
    for (const [key, tag] of resolved) {
      const row = final.get(key);
      if (row) resolved.set(key, row);
    }
  }
  return unique.map(name => resolved.get(tagKey(name))!);
}

// The merge must be all-or-nothing against a concurrent merge or rename of the
// same tags. Every statement therefore repeats the identical guard: the source
// still exists under its expected id, display name and key, AND the destination
// still exists under its expected id and key. If the source was renamed
// (Alpha -> Gamma) after the plan, its old key must not be deleted and its new
// key must not be lost; the whole batch is a no-op instead.
const sourceGuard = `EXISTS(SELECT 1 FROM tags WHERE id=? AND name=? AND name_key IS ?)`;
const targetGuard = `EXISTS(SELECT 1 FROM tags WHERE id=? AND name_key IS ?)`;

// Pure statement plan shared by the Worker merge and the batched apply plan.
// The last statement (DELETE ... RETURNING) reports whether the merge applied.
export function mergeTagStatements(source: TagRow, target: TagRow, extra: SqlStatement = { sql: '1', binds: [] }): SqlStatement[] {
  const sourceKey = canonicalKey(source), targetKey = canonicalKey(target);
  // The survivor's key after the fill statement: an existing key is unchanged,
  // a NULL key becomes targetKey. Later statements must match that state.
  const afterKey = target.name_key ?? targetKey;
  const sourceBinds: (string | null)[] = [source.id, source.name, source.name_key];
  const beforeBinds: (string | null)[] = [target.id, target.name_key];
  const afterBinds: (string | null)[] = [target.id, afterKey];
  const guard = `${sourceGuard} AND ${targetGuard} AND (${extra.sql})`;
  return [
    // Fill the survivor key first. If a collision blocks this write, every
    // later statement's destination guard fails, so nothing is half-applied.
    { sql: `UPDATE tags SET name_key=? WHERE id=? AND name_key IS NULL AND ${guard}
        AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=? AND id<>?)`,
      binds: [targetKey, target.id, ...sourceBinds, ...beforeBinds, ...extra.binds, targetKey, target.id] },
    { sql: `INSERT OR IGNORE INTO item_tags(item_id,tag_id)
        SELECT item_id,? FROM item_tags WHERE tag_id=? AND ${guard}`,
      binds: [target.id, source.id, ...sourceBinds, ...afterBinds, ...extra.binds] },
    { sql: `INSERT OR REPLACE INTO tag_aliases(alias_key,tag_id)
        SELECT ?,? WHERE ?<>'' AND ${guard}
        AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=? AND id<>?)`,
      binds: [sourceKey, target.id, sourceKey, ...sourceBinds, ...afterBinds, ...extra.binds, sourceKey, source.id] },
    { sql: `INSERT OR REPLACE INTO tag_aliases(alias_key,tag_id)
        SELECT alias_key,? FROM tag_aliases WHERE tag_id=? AND ${guard}
        AND NOT EXISTS(SELECT 1 FROM tags t WHERE t.name_key=tag_aliases.alias_key AND t.id<>?)`,
      binds: [target.id, source.id, ...sourceBinds, ...afterBinds, ...extra.binds, target.id] },
    { sql: `DELETE FROM tags WHERE id=? AND id<>? AND ${guard} RETURNING id`,
      binds: [source.id, target.id, ...sourceBinds, ...afterBinds, ...extra.binds] },
  ];
}

// One transaction: move assignments, turn the source key and its aliases into
// aliases of the target, then delete the source. Manual flags are untouched.
// Returns false when a concurrent change made the whole plan a no-op.
export async function mergeTags(db: D1Database, source: TagRow, target: TagRow): Promise<boolean> {
  const statements = mergeTagStatements(source, target);
  const results = await db.batch(statements.map(statement => db.prepare(statement.sql).bind(...statement.binds)));
  return (results.at(-1)?.results.length ?? 0) > 0;
}

// Pure rename plan. A display rename keeps the key. A KEY change atomically
// updates name and name_key and records the old key as an alias of the same tag,
// so older spellings keep resolving. If another tag already claims the new key
// the whole plan is a no-op (the caller merges instead when it can see it).
// The last statement (UPDATE ... RETURNING) reports whether the rename applied.
// A rename that is part of a merge passes the merge source row so every
// statement shares that merge's validity guard.
export function renameTagStatements(source: TagRow, name: string, mergeSource?: TagRow, extra: SqlStatement = { sql: '1', binds: [] }): SqlStatement[] {
  name = name.normalize('NFKC').trim();
  const oldKey = canonicalKey(source), newKey = tagKey(name);
  if (!newKey || (source.name === name && source.name_key === newKey)) return [];
  const sourceBinds: (string | null)[] = [source.id, source.name, source.name_key];
  const mergeGuard = mergeSource === undefined ? '' : ` AND ${sourceGuard}`;
  const mergeBinds: (string | null)[] = mergeSource === undefined ? []
    : [mergeSource.id, mergeSource.name, mergeSource.name_key];
  const update = { sql: `UPDATE tags SET name=?,name_key=? WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM tags WHERE name=? AND id<>?)
      AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=? AND id<>?)
      AND ${sourceGuard}${mergeGuard} AND (${extra.sql})
    RETURNING id`,
    binds: [name, newKey, source.id, name, source.id, newKey, source.id, ...sourceBinds, ...mergeBinds, ...extra.binds] };
  if (oldKey === newKey) return [update];
  return [
    { sql: `INSERT OR REPLACE INTO tag_aliases(alias_key,tag_id)
        SELECT ?,? WHERE ?<>'' AND ${sourceGuard}
        AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=? AND id<>?)
        AND NOT EXISTS(SELECT 1 FROM tags WHERE name=? AND id<>?)${mergeGuard} AND (${extra.sql})`,
      binds: [oldKey, source.id, oldKey, ...sourceBinds, newKey, source.id, name, source.id, ...mergeBinds, ...extra.binds] },
    update,
  ];
}

// Returns false when a concurrent change made the rename a no-op.
export async function renameTagName(db: D1Database, source: TagRow, name: string): Promise<boolean> {
  const statements = renameTagStatements(source, name);
  if (!statements.length) return true;
  const results = await db.batch(statements.map(statement => db.prepare(statement.sql).bind(...statement.binds)));
  return (results.at(-1)?.results.length ?? 0) > 0;
}

export type TagIntent = { id: string; name: string; key: string };

// Deduplicate wanted names by canonical key before writing them.
export function tagIntents(names: string[]): TagIntent[] {
  const seen = new Set<string>(), intents: TagIntent[] = [];
  for (const raw of names) {
    const name = raw.normalize('NFKC').trim();
    if (!name) continue;
    const key = tagKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    intents.push({ id: crypto.randomUUID(), name, key });
  }
  return intents;
}

// Create only keys that are still unresolved at execution time; never abort on
// a concurrent creator (UNIQUE name_key or name).
export function insertTagsSql(guard: string): string {
  return `INSERT INTO tags(id,name,name_key)
    SELECT json_extract(j.value,'$.id'),json_extract(j.value,'$.name'),json_extract(j.value,'$.key')
    FROM json_each(?) j
    WHERE ${guard}
      AND NOT EXISTS(SELECT 1 FROM tags WHERE name_key=json_extract(j.value,'$.key'))
      AND NOT EXISTS(SELECT 1 FROM tag_aliases WHERE alias_key=json_extract(j.value,'$.key'))
    ON CONFLICT DO NOTHING`;
}

// Resolve each wanted key in SQL: surviving tag name_key -> alias -> a legacy
// NULL-key tag with the exact name. A tag merged away between the read and the
// batch therefore resolves to its survivor, and an unresolved tag is dropped.
export function insertItemTagsSql(guard: string, manualColumn: 'tags_manual' | null): string {
  return `INSERT INTO item_tags(item_id,tag_id)
    SELECT ?, resolved.id FROM (
      SELECT COALESCE(
        (SELECT id FROM tags WHERE name_key=json_extract(j.value,'$.key')),
        (SELECT tag_id FROM tag_aliases WHERE alias_key=json_extract(j.value,'$.key')),
        (SELECT id FROM tags WHERE name_key IS NULL AND name=json_extract(j.value,'$.name') LIMIT 1)) AS id
      FROM json_each(?) j
    ) resolved
    WHERE ${guard} AND resolved.id IS NOT NULL${manualColumn ? ` AND (SELECT ${manualColumn} FROM items WHERE id=?)=0` : ''}
    ON CONFLICT DO NOTHING`;
}
