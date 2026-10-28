import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { listItems } from '../src/server/library';
it('backfills existing addenda into the search index', async () => {
  const db = env.LEGACY_DB;
  await applyD1Migrations(db, env.TEST_MIGRATIONS.filter(m => !m.name.startsWith('0016')));
  await db.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('a','https://e.test','https://e.test','web','web',1)").run();
  await db.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('x','a','backfillword','https://e.test',1)").run();
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  expect((await listItems(db,{q:'backfillword'})).items).toMatchObject([{id:'a'}]);
});
