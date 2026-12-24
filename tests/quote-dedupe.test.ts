import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/server';
import { fetchItemContent } from '../src/server/content';
import { processItem } from '../src/server/ai/process';
import { encrypt, randomToken, sha256 } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { mockQueue } from './queue-mock';

const origin = 'http://localhost:5173';
const encryptionKey = btoa('q'.repeat(32));

async function insertItem(id: string, post: string, status: string, quotes: unknown[] = []) {
  const url = `https://x.com/i/status/${post}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,
    content_text,quoted_content,dedupe_key,read_at) VALUES(?,?,?,'x','web',1,?,'done','text',?,?,123)`)
    .bind(id, url, url, status, JSON.stringify(quotes), `x:${post}`).run();
  await env.DB.prepare('INSERT INTO item_posts(post_id,item_id) VALUES(?,?)').bind(post, id).run();
}

const quote = { post_id: '100', url: 'https://x.com/i/status/100',
  author: { name: 'Original', screen_name: 'original' }, text: 'Original text' };

describe('quote deduplication contracts', () => {
  it('returns the existing quoting item when its quoted original is saved later, without a fetch job', async () => {
    const url = 'https://x.com/i/status/200';
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key)
      VALUES('quoting',?,?,'x','web',1,'x:200')`).bind(url, url).run();
    const post = { id: '200', text: 'Additional information', author: { name: 'A', screen_name: 'a' },
      quote: { id: quote.post_id, text: quote.text, author: quote.author } };
    const fetcher = vi.fn<Fetcher>().mockImplementation(async input => String(input).includes('/2/status/')
      ? Response.json({ code: 200, status: post }) : Response.json({ code: 200, status: post, thread: [] }));
    expect(await fetchItemContent(env.DB, 'quoting', fetcher)).toBe('done');
    await env.DB.prepare("UPDATE items SET status='done',read_at=123 WHERE id='quoting'").run();
    const token = randomToken();
    await env.DB.prepare('INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES(?,?,?,?,?)')
      .bind('token', 'test', 'ios', await sha256(token), Date.now()).run();
    const jobs = mockQueue();
    const bindings = { ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: origin,
      SETUP_SECRET: '', ENCRYPTION_KEY: encryptionKey } as Bindings;
    const ctx = createExecutionContext();
    const response = await app.request(`${origin}/api/ingest`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://x.com/original/status/100' }) }, bindings, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'quoting', duplicate: true });
    expect(jobs.send).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT item_id FROM item_keys WHERE dedupe_key='x:100'").first('item_id')).toBe('quoting');
    const ctx2 = createExecutionContext();
    const again = await app.request(`${origin}/api/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://x.com/i/status/100' }) }, bindings, ctx2);
    await waitOnExecutionContext(ctx2);
    expect(await again.json()).toMatchObject({ id: 'quoting', duplicate: true });
    expect(jobs.send).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(1);
    expect(await env.DB.prepare("SELECT read_at FROM items WHERE id='quoting'").first('read_at')).toBe(123);
  });

  it('does not summarize a new quote while its saved target is pending', async () => {
    await insertItem('original', '100', 'pending');
    const url = 'https://x.com/i/status/200';
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key)
      VALUES('quoting',?,?,'x','web',2,'x:200')`).bind(url, url).run();
    const post = { id: '200', text: 'Additional information', author: { name: 'A', screen_name: 'a' },
      quote: { id: '100', text: 'Original text', author: { name: 'Original', screen_name: 'original' } } };
    const fetcher = vi.fn<Fetcher>().mockImplementation(async input => String(input).includes('/2/status/')
      ? Response.json({ code: 200, status: post }) : Response.json({ code: 200, status: post, thread: [] }));
    expect(await fetchItemContent(env.DB, 'quoting', fetcher)).toBe('done');
    expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='quoting'").first('quote_target_id')).toBe('original');
    await env.DB.prepare("UPDATE settings SET ai_provider='openai',ai_model='gpt-6-luna',ai_api_key_encrypted=?")
      .bind(await encrypt('test-key', encryptionKey)).run();
    const ai = vi.fn<Fetcher>();
    const bindings = { ...env, JOBS: mockQueue(), SETUP_SECRET: '', ENCRYPTION_KEY: encryptionKey,
      CF_ACCOUNT_ID: 'test', AI_GATEWAY_ID: 'test', CF_AIG_TOKEN: 'test' } as Bindings;
    expect(await processItem(bindings, 'quoting', ai)).toBe('deferred');
    expect(ai).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT status FROM items WHERE id='quoting'").first('status')).toBe('pending');
  });

  it('waits when an earlier pending post quotes the same unsaved source', async () => {
    const post = (id: string) => ({ id, text: `Commentary ${id}`,
      author: { name: 'A', screen_name: 'a' },
      quote: { id: quote.post_id, text: quote.text, author: quote.author } });
    for (const [itemId, postId, createdAt] of [['first', '201', 1], ['second', '202', 2]] as const) {
      const url = `https://x.com/i/status/${postId}`;
      await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key)
        VALUES(?,?,?,'x','web',?,?)`).bind(itemId, url, url, createdAt, `x:${postId}`).run();
      const fetcher = vi.fn<Fetcher>().mockImplementation(async input => String(input).includes('/2/status/')
        ? Response.json({ code: 200, status: post(postId) })
        : Response.json({ code: 200, status: post(postId), thread: [] }));
      expect(await fetchItemContent(env.DB, itemId, fetcher)).toBe('done');
    }
    await env.DB.prepare("UPDATE settings SET ai_provider='openai',ai_model='gpt-6-luna',ai_api_key_encrypted=?")
      .bind(await encrypt('test-key', encryptionKey)).run();
    const ai = vi.fn<Fetcher>();
    const bindings = { ...env, JOBS: mockQueue(), SETUP_SECRET: '', ENCRYPTION_KEY: encryptionKey,
      CF_ACCOUNT_ID: 'test', AI_GATEWAY_ID: 'test', CF_AIG_TOKEN: 'test' } as Bindings;
    expect(await processItem(bindings, 'second', ai)).toBe('deferred');
    expect(ai).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT status FROM items WHERE id='second'").first('status')).toBe('pending');
  });
});
import { mergeItems } from '../src/server/dedupe';
import { countingDb } from './counting-db';

it('matches expanded web links and limits references within the query and bind budget', async () => {
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,dedupe_key) VALUES('web','https://www.example.com/a?utm_source=x','https://www.example.com/a','web','web',1,'done','web:example.com/a')`).run();
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES('q','https://x.com/i/status/500','https://x.com/i/status/500','x','web',2,'x:500')`).run();
  const post = { id: '500', text: 'link https://t.co/abc', author: {name:'A',screen_name:'a'},
    entities: { urls: [{ expanded_url: 'https://www.example.com/a?utm_source=x' }, ...Array.from({length: 25}, (_, i) => ({expanded_url: `https://other.example/${i}`}))] } };
  const fetcher = vi.fn<Fetcher>().mockImplementation(async input => String(input).includes('/2/status/')
    ? Response.json({status: post}) : Response.json({code:200,status:post,thread:[]}));
  const counting = countingDb(env.DB);
  expect(await fetchItemContent(counting.db, 'q', fetcher)).toBe('done');
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='q'").first('quote_target_id')).toBe('web');
  expect(await env.DB.prepare("SELECT COUNT(*) FROM item_refs WHERE item_id='q'").first()).toEqual({'COUNT(*)': 26});
  expect(counting.state.queries).toBeLessThanOrEqual(50);
  expect(counting.state.maxBinds).toBeLessThanOrEqual(100);
});

it('moves references and absorbed keys and repoints quote targets when merging', async () => {
  await insertItem('keep', '301', 'done');
  await insertItem('lose', '302', 'pending');
  await insertItem('waiting', '303', 'pending');
  await env.DB.prepare("INSERT INTO item_refs VALUES('x:100','lose')").run();
  await env.DB.prepare("INSERT INTO item_keys VALUES('x:101','lose')").run();
  await env.DB.prepare("UPDATE items SET quote_target_id='lose' WHERE id='waiting'").run();
  expect(await mergeItems(env.DB, ['keep','lose'])).toMatchObject({kept:'keep'});
  expect(await env.DB.prepare("SELECT item_id FROM item_refs WHERE ref_key='x:100'").first('item_id')).toBe('keep');
  expect(await env.DB.prepare("SELECT item_id FROM item_keys WHERE dedupe_key='x:101'").first('item_id')).toBe('keep');
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='waiting'").first('quote_target_id')).toBe('keep');
});

it('selects the done target when a later thread post quotes multiple saved items', async () => {
  await insertItem('first-target', '100', 'pending');
  await insertItem('done-target', '101', 'done');
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES('q','https://x.com/i/status/501','https://x.com/i/status/501','x','web',3,'x:501')`).run();
  const author = {name:'A',screen_name:'a'};
  const quoted = (id: string) => ({id,text:'quoted',author});
  const first = {id:'501',text:'first',author,quote:quoted('100')};
  const second = {id:'502',text:'second',author,replying_to:{status:'501',screen_name:'a'},quote:quoted('101')};
  const fetcher = vi.fn<Fetcher>().mockImplementation(async input => String(input).includes('/2/status/')
    ? Response.json({status:first}) : Response.json({code:200,status:first,thread:[second]}));
  expect(await fetchItemContent(env.DB, 'q', fetcher)).toBe('done');
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='q'").first('quote_target_id')).toBe('done-target');
});

it('requeues a quote once its target is done while untyped reservations remain blocked', async () => {
  const { reserveUsageResult } = await import('../src/server/ai/store');
  const { requeuePending } = await import('../src/server/jobs');
  const { requestResummary } = await import('../src/server/ai/routes');
  await insertItem('target', '700', 'done');
  await insertItem('waiting', '701', 'pending');
  await env.DB.prepare("UPDATE items SET quote_target_id='target' WHERE id='waiting'").run();
  await env.DB.prepare("UPDATE settings SET ai_provider='google',ai_model='gemini-helium',ai_api_key_encrypted='test'").run();
  const version = Number(await env.DB.prepare('SELECT ai_config_version FROM settings').first('ai_config_version'));
  expect(await reserveUsageResult(env.DB, { id: 'res', operationId: 'op', itemId: 'waiting', model: 'gemini-helium', input: 100, output: 100, cost: 0.001, version, purpose: 'summary' })).toBe('deferred');
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first('n')).toBe(0);
  const jobs = mockQueue();
  const bindings = { ...env, JOBS:jobs, SETUP_SECRET:'', ENCRYPTION_KEY:encryptionKey, CF_ACCOUNT_ID:'test', AI_GATEWAY_ID:'test', CF_AIG_TOKEN:'test' } as Bindings;
  expect(await requeuePending(bindings)).toBe(1);
  expect(jobs.sendBatch).toHaveBeenCalled();
});

it('clears pending when a partial thread merges its own target', async () => {
  await insertItem('keep','801','done'); await insertItem('lose','802','pending');
  await env.DB.prepare("UPDATE items SET quote_target_id='lose' WHERE id='keep'").run();
  expect(await mergeItems(env.DB,['keep','lose'])).toMatchObject({kept:'keep'});
  expect(await env.DB.prepare("SELECT quote_target_id,quote_pending FROM items WHERE id='keep'").first()).toEqual({quote_target_id:null,quote_pending:0});
});
it.each([['q','p'],['p','q']])('avoids reference cycles fetching %s then %s', async (first,second) => {
  const ids: Record<string,string> = {p:'901',q:'902'};
  for (const name of ['p','q']) await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES(?,?,?,'x','web',1,?)").bind(name,`https://x.com/i/status/${ids[name]}`,`https://x.com/i/status/${ids[name]}`,`x:${ids[name]}`).run();
  const fetchOne = async (name: string) => {
    const post = {id:ids[name],text:'comment',author:{name:'A',screen_name:'a'},entities:{urls:[{expanded_url:'https://example.com/shared'}]}, ...(name==='q'?{quote:{id:'901',text:'p',author:{name:'A',screen_name:'a'}}}:{})};
    const fetcher=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:post}):Response.json({code:200,status:post,thread:[]}));
    expect(await fetchItemContent(env.DB,name,fetcher)).toBe('done');
  };
  await fetchOne(first); await fetchOne(second);
  const rows=(await env.DB.prepare("SELECT id,quote_target_id FROM items ORDER BY id").all()).results;
  expect(rows).not.toEqual([{id:'p',quote_target_id:'q'},{id:'q',quote_target_id:'p'}]);
});
it('matches the twenty-first reference within budget', async () => {
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,dedupe_key) VALUES('web','https://example.com/target','https://example.com/target','web','web',1,'done','web:example.com/target')").run();
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES('q','https://x.com/i/status/999','https://x.com/i/status/999','x','web',2,'x:999')").run();
  const post={id:'999',text:'links',author:{name:'A',screen_name:'a'},entities:{urls:[...Array.from({length:20},(_,i)=>({expanded_url:`https://other.example/${i}`})),{expanded_url:'https://example.com/target'}]}};
  const fetcher=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:post}):Response.json({code:200,status:post,thread:[]}));
  const count=countingDb(env.DB); expect(await fetchItemContent(count.db,'q',fetcher)).toBe('done');
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='q'").first('quote_target_id')).toBe('web');
  expect(count.state.queries).toBeLessThanOrEqual(50); expect(count.state.maxBinds).toBeLessThanOrEqual(100);
});

it('fails closed when more than 100 references are present', async () => {
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES('q','https://x.com/i/status/998','https://x.com/i/status/998','x','web',2,'x:998')").run();
  const post={id:'998',text:'links',author:{name:'A',screen_name:'a'},entities:{urls:Array.from({length:101},(_,i)=>({expanded_url:`https://other.example/${i}`}))}};
  const fetcher=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:post}):Response.json({code:200,status:post,thread:[]}));
  const count=countingDb(env.DB); expect(await fetchItemContent(count.db,'q',fetcher)).toBe('failed');
  expect(await env.DB.prepare("SELECT fetch_status,fetch_error,fetch_retryable FROM items WHERE id='q'").first()).toEqual({fetch_status:'failed',fetch_error:'too_many_refs',fetch_retryable:0});
  const ai=vi.fn<Fetcher>(); const bindings={...env,DB:count.db,JOBS:mockQueue(),SETUP_SECRET:'',ENCRYPTION_KEY:encryptionKey} as Bindings;
  expect(await processItem(bindings,'q',ai)).toBe('deferred'); expect(ai).not.toHaveBeenCalled();
  expect(count.state.queries).toBeLessThanOrEqual(50); expect(count.state.maxBinds).toBeLessThanOrEqual(100);
});

it('retains later quote IDs after the quote body budget is exhausted', async () => {
  await insertItem('target','100','done');
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES('q','https://x.com/i/status/500','https://x.com/i/status/500','x','web',2,'x:500')").run();
  const author={name:'A',screen_name:'a'};
  const first={id:'500',text:'first',author,quote:{id:'999',text:'x'.repeat(30000),author}};
  const second={id:'501',text:'second',author,replying_to:{status:'500',screen_name:'a'},quote:{id:'100',text:'target',author}};
  const fetcher=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:first}):Response.json({code:200,status:first,thread:[second]}));
  expect(await fetchItemContent(env.DB,'q',fetcher)).toBe('done');
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='q'").first('quote_target_id')).toBe('target');
});

it('breaks a cycle when a complete thread absorbs an earlier partial reply', async () => {
  for (const [id, post, created] of [['a','902',1],['b','901',2],['c','903',3]] as const) {
    const url=`https://x.com/i/status/${post}`;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES(?,?,?,'x','web',?,?)").bind(id,url,url,created,`x:${post}`).run();
  }
  const author={name:'A',screen_name:'a'};
  const reply={id:'902',text:'返信',author,replying_to:{status:'901',screen_name:'a'},quote:{id:'903',text:'引用',author}};
  const root={id:'901',text:'元の投稿',author};
  const partial=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:reply}):Response.json({code:200,status:reply,thread:[]}));
  expect(await fetchItemContent(env.DB,'a',partial)).toBe('done');
  await env.DB.prepare("UPDATE items SET quote_target_id='b',quote_pending=1,fetch_status='done',content_text='引用' WHERE id='c'").run();
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='a'").first('quote_target_id')).toBe('c');
  const complete=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:root}):Response.json({code:200,status:root,thread:[reply]}));
  const count=countingDb(env.DB);
  expect(await fetchItemContent(count.db,'b',complete)).toBe('merged');
  expect(count.state.queries).toBeLessThanOrEqual(50);
  expect(count.state.maxBinds).toBeLessThanOrEqual(100);
  expect(await env.DB.prepare("SELECT quote_target_id,quote_pending FROM items WHERE id='a'").first()).toEqual({quote_target_id:null,quote_pending:0});
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='c'").first('quote_target_id')).toBe('a');
  await env.DB.prepare("UPDATE settings SET ai_provider='google',ai_model='gemini-helium',ai_thinking_level='low',ai_api_key_encrypted=?,daily_limit=100,ai_paused=0").bind(await encrypt('key', encryptionKey)).run();
  const bindings = { ...env, JOBS: mockQueue(), ENCRYPTION_KEY: encryptionKey, SETUP_SECRET: '', CF_ACCOUNT_ID: 'test', AI_GATEWAY_ID: 'test', CF_AIG_TOKEN: 'test' } as Bindings;
  const response = (data: unknown) => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } });
  const ai=vi.fn<Fetcher>().mockResolvedValueOnce(response({title:'題名',points:['事実一','事実二','事実三'],summary:'概要',tags:['情報'],list_ids:[]})).mockResolvedValueOnce(response({new_info:false,addendum:''}));
  expect(await processItem(bindings,'a',ai)).toBe('done');
  expect(await processItem(bindings,'c',ai)).toBe('done');
  expect(ai).toHaveBeenCalledTimes(2);
});

it.each([2,3])('cron dissolves one dependency in a %i-cycle', async size => {
  const { dedupeSweep } = await import('../src/server/dedupe');
  for (let i=0;i<size;i++) {
    const url=`https://example.com/${i}`;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES(?,?,?,'web','web',?,'pending','done',?)").bind(`cycle${i}`,url,url,i,`key${i}`).run();
  }
  for (let i=0;i<size;i++) await env.DB.prepare('UPDATE items SET quote_target_id=?,quote_pending=1 WHERE id=?').bind(`cycle${(i+1)%size}`,`cycle${i}`).run();
  await dedupeSweep(env.DB);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE quote_target_id IS NULL AND quote_pending=0').first('n')).toBe(1);
});
