import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('0013 tag migration', () => {
  it('keeps every ai_usage row and adds tag suggestion purposes and tag keys', async () => {
    const db = env.LEGACY_DB;
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter(m => !m.name.startsWith('0022') && !m.name.startsWith('0011') && !m.name.startsWith('0013')));
    await db.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('item','https://example.com/','https://example.com/','web','web',123)`).run();
    await db.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,
      operation_id,purpose,state,service_slot) VALUES
      ('a','item','openai','m',1,2,0.01,1,'op1','summary','settled','primary'),
      ('b',NULL,'google','m',3,4,0,2,'op2','test','reserved','fallback')`).run();
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    expect((await db.prepare('SELECT id,item_id,purpose,state,service_slot FROM ai_usage ORDER BY id').all()).results).toEqual([
      { id: 'a', item_id: 'item', purpose: 'summary', state: 'settled', service_slot: 'primary' },
      { id: 'b', item_id: null, purpose: 'test', state: 'reserved', service_slot: 'fallback' },
    ]);
    await db.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose)
      VALUES('c',NULL,'openai','m',1,2,0.01,3,'tag_suggest')`).run();
    await expect(db.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose)
      VALUES('d',NULL,'openai','m',1,2,0.01,4,'other')`).run()).rejects.toThrow();
    const tagColumns = (await db.prepare('PRAGMA table_info(tags)').all()).results as { name: string }[];
    expect(tagColumns.map(column => column.name)).toContain('name_key');
    const settingsColumns = (await db.prepare('PRAGMA table_info(settings)').all()).results as { name: string }[];
    expect(settingsColumns.map(column => column.name)).toContain('tag_suggested_at');
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tag_aliases'").first()).toEqual({ name: 'tag_aliases' });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM ai_usage').first<{ n: number }>()).toEqual({ n: 3 });
  });
});
