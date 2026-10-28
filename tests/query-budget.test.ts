import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runScheduled } from '../src/server/jobs';
import { countingDb } from './counting-db';
import { mockQueue } from './queue-mock';

describe('Cron query budget', () => {
  it('stays under 45 D1 queries with 100 NULL keys and 10+ duplicate groups', async () => {
    // 15 duplicate groups of two items (the sweep merges at most 10 per run).
    for (let group = 0; group < 15; group++) {
      for (const index of [0, 1]) {
        const id = `d${group}-${index}`, url = `https://dup.example/${group}?n=${index}`;
        await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key)
          VALUES(?,?,?,'web','web',?,?)`).bind(id, url, url, group * 10 + index, `web:dup.example/${group}`).run();
      }
    }
    // 100 items that still need a dedupe key.
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100)
      INSERT INTO items(id,url,canonical_url,kind,source,created_at)
      SELECT printf('n%03d',x),printf('https://null.example/%d',x),printf('https://null.example/%d',x),'web','web',x FROM n`).run();
    const counting = countingDb(env.DB), jobs = mockQueue();
    await runScheduled({ ...env, DB: counting.db, JOBS: jobs } as unknown as Parameters<typeof runScheduled>[0]);
    expect(counting.state.queries).toBeLessThanOrEqual(45);
    expect(counting.state.maxBinds).toBeLessThanOrEqual(100);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE dedupe_key IS NULL').first<{ n: number }>())).toEqual({ n: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first<{ n: number }>()).toEqual({ n: 120 });
  });
});
