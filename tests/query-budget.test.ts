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

it('keeps fetching 20 expanded references within the D1 budget', async () => {
  const { fetchItemContent } = await import('../src/server/content');
  const url = 'https://x.com/i/status/900';
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES('budget',?,?,'x','web',1,'x:900')`).bind(url,url).run();
  const post = {id:'900',text:'links',author:{name:'A',screen_name:'a'},entities:{urls:Array.from({length:20}, (_,i) => ({expanded_url:`https://example.com/${i}`}))}};
  const fetcher = async (input: RequestInfo | URL) => String(input).includes('/2/status/') ? Response.json({status:post}) : Response.json({code:200,status:post,thread:[]});
  const counting = countingDb(env.DB);
  expect(await fetchItemContent(counting.db,'budget',fetcher)).toBe('done');
  expect(counting.state.queries).toBe(7);
  expect(counting.state.maxBinds).toBe(21);
});

it('keeps guarded absorption bounded with maximum reference inputs', async () => {
  const { applyAddendum } = await import('../src/server/ai/process');
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES('t','https://example.com/t','https://example.com/t','web','web',1,'done','done','t')`).run();
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key,quote_target_id,ai_claim_id) VALUES('n','https://example.com/n','https://example.com/n','web','web',2,'processing','done','n','t','claim')`).run();
  await env.DB.batch(Array.from({length:100},(_,i)=>env.DB.prepare('INSERT INTO item_posts(post_id,item_id) VALUES(?,?)').bind(`${i}`,'n')));
  await env.DB.batch(Array.from({length:20},(_,i)=>env.DB.prepare('INSERT INTO item_refs(ref_key,item_id) VALUES(?,?)').bind(`x:${i}`,'n')));
  const counting = countingDb(env.DB);
  expect(await applyAddendum(counting.db,'n','t','claim',{new_info:true,addendum:'新情報です。'})).toBe('done');
  expect(counting.state.queries).toBe(2); expect(counting.state.maxBinds).toBe(7);
});

it('bounds detail and list queries with 100 addenda', async () => {
  const { detail, listItems } = await import('../src/server/library');
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('a','https://e.test/a','https://e.test/a','web','web',1)").run();
  await env.DB.batch(Array.from({length:100},(_,i)=>env.DB.prepare('INSERT INTO item_addenda(id,item_id,source_url,text,created_at) VALUES(?,?,?,?,?)').bind(`a${i}`,'a','https://e.test','text',i)));
  const count = countingDb(env.DB);
  expect((await detail(count.db,'a'))?.addenda).toHaveLength(100);
  expect((await listItems(count.db)).items[0]).toMatchObject({has_unread_addenda:true});
  expect(count.state.queries).toBeLessThanOrEqual(50);
  expect(count.state.maxBinds).toBeLessThanOrEqual(100);
});
