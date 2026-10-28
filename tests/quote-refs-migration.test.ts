import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { expect, it } from 'vitest';

it('backfills valid quoted post IDs without processing malformed entries', async () => {
  const db = env.LEGACY_DB;
  await applyD1Migrations(db, env.TEST_MIGRATIONS.filter(m => m.name < '0014'));
  await db.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,quoted_content)
    VALUES('q','https://x.com/i/status/2','https://x.com/i/status/2','x','web',1,?)`)
    .bind(JSON.stringify([{post_id:'00123'}, {post_id:'00'}, {post_id:'abc'}, 'bad', {post_id:'4x'}])).run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect((await db.prepare('SELECT ref_key,item_id FROM item_refs').all()).results).toEqual([{ref_key:'x:123',item_id:'q'}]);
});
