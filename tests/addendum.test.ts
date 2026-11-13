import { env } from 'cloudflare:workers';
import { expect, it, vi } from 'vitest';
import { encrypt, randomToken, sha256 } from '../src/server/crypto';
import { app } from '../src/server';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { applyAddendum, processItem } from '../src/server/ai/process';
import { mergeItems, findDuplicate } from '../src/server/dedupe';
import { requeuePending } from '../src/server/jobs';
import { requestResummary } from '../src/server/ai/routes';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { mockQueue } from './queue-mock';
import { countingDb } from './counting-db';

const key = btoa('q'.repeat(32));
async function setup(targetStatus = 'done', provider = 'openai') {
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key,read_at,title_summary,detail_summary) VALUES('t','https://example.com/t','https://example.com/t','web','web',1,?,'done','対象','web:example.com/t',123,'対象','{"points":["事実"],"summary":"事実"}')`).bind(targetStatus).run();
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key,quote_target_id) VALUES('n','https://x.com/i/status/2','https://x.com/i/status/2','x','web',2,'pending','done','新しい情報','x:2','t')`).run();
  await env.DB.prepare("INSERT INTO item_posts VALUES('2','n')").run();
  await env.DB.prepare("INSERT INTO item_refs VALUES('x:1','n')").run();
  await env.DB.prepare('UPDATE settings SET ai_provider=?,ai_model=?,ai_api_key_encrypted=?,daily_limit=100,ai_paused=0').bind(provider,provider === 'deepseek' ? 'deepseek-flash' : 'gpt-6-luna',await encrypt('key',key)).run();
  return { ...env, JOBS: mockQueue(), ENCRYPTION_KEY:key, SETUP_SECRET:'', CF_ACCOUNT_ID:'test', AI_GATEWAY_ID:'test', CF_AIG_TOKEN:'test' } as Bindings;
}
const response = (data: unknown) => Response.json({ choices:[{message:{content: JSON.stringify(data)},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10} });
it.each([true,false])('absorbs a quote with new_info=%s and respects unread state', async newInfo => {
  const envs = await setup();
  const counting = countingDb(env.DB); envs.DB = counting.db;
  const fetcher = vi.fn<Fetcher>().mockResolvedValue(response({new_info:newInfo,addendum:newInfo?'新しい事実です。':''}));
  expect(await processItem(envs,'n',fetcher)).toBe('done');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT read_at FROM items WHERE id='t'").first('read_at')).toBe(newInfo?null:123);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM item_addenda WHERE item_id='t'").first('n')).toBe(Number(newInfo));
  expect(await env.DB.prepare("SELECT target_id FROM item_redirects WHERE id='n'").first('target_id')).toBe('t');
  expect(await env.DB.prepare("SELECT id FROM items WHERE id='n'").first()).toBeNull();
  expect(await findDuplicate(env.DB,'https://x.com/i/status/2','x:2','2')).toBe('t');
  expect(await env.DB.prepare("SELECT item_id FROM ai_usage WHERE purpose='summary'").first('item_id')).toBeNull();
  expect(counting.state.queries).toBeLessThanOrEqual(50); expect(counting.state.maxBinds).toBeLessThanOrEqual(100);
});
it('waits for target, then requeues', async () => {
  const envs=await setup('pending'); const fetcher=vi.fn<Fetcher>();
  expect(await processItem(envs,'n',fetcher)).toBe('deferred'); expect(fetcher).not.toHaveBeenCalled();
  await env.DB.prepare("UPDATE items SET status='done' WHERE id='t'").run();
  expect(await requeuePending(envs)).toBe(1);
});
it('fails after three invalid judgments and manual retry uses judgment', async () => {
  const envs=await setup(); const bad=vi.fn<Fetcher>().mockImplementation(async()=>response({bad:true}));
  expect(await processItem(envs,'n',bad)).toBe('retry'); expect(await processItem(envs,'n',bad)).toBe('retry'); expect(await processItem(envs,'n',bad)).toBe('failed');
  expect(await env.DB.prepare("SELECT error FROM items WHERE id='n'").first('error')).toBe('addendum_failed');
  await requestResummary(envs,'n');
  expect(await processItem(envs,'n',vi.fn<Fetcher>().mockResolvedValue(response({new_info:false,addendum:''})))).toBe('done');
});
it('applies the same result to a merged survivor', async () => {
  const envs=await setup();
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES('s','https://example.com/s','https://example.com/s','web','web',0,'done','done','web:example.com/s')`).run();
  const fetcher=vi.fn<Fetcher>().mockImplementation(async()=>{ expect(await mergeItems(env.DB,['s','t'])).toMatchObject({kept:'s'}); return response({new_info:true,addendum:'新情報です。'}); });
  expect(await processItem(envs,'n',fetcher)).toBe('done'); expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT item_id FROM item_addenda").first('item_id')).toBe('s');
});
it.each(['daily_limit','ai_paused'])('does not call AI when %s blocks it', async field=>{
  const envs=await setup(); await env.DB.prepare(`UPDATE settings SET ${field}=?`).bind(field==='daily_limit'?0:1).run();
  const fetcher=vi.fn<Fetcher>(); expect(await processItem(envs,'n',fetcher)).toBe('deferred'); expect(fetcher).not.toHaveBeenCalled();
});
it('uses DeepSeek repair for invalid output', async()=>{
  const envs=await setup('done','deepseek'); const fetcher=vi.fn<Fetcher>().mockResolvedValueOnce(response({bad:true})).mockResolvedValueOnce(response({new_info:false,addendum:''}));
  expect(await processItem(envs,'n',fetcher)).toBe('done'); expect(fetcher).toHaveBeenCalledTimes(2);
});
it('uses primary fallback for a transient failure', async()=>{
  const envs=await setup();
  await env.DB.prepare("UPDATE settings SET ai_fallback_provider='deepseek',ai_fallback_model='deepseek-flash',ai_fallback_api_key_encrypted=?").bind(await encrypt('fallback',key)).run();
  const fetcher=vi.fn<Fetcher>().mockResolvedValueOnce(new Response('',{status:500})).mockResolvedValueOnce(response({new_info:false,addendum:''}));
  expect(await processItem(envs,'n',fetcher)).toBe('done'); expect(fetcher).toHaveBeenCalledTimes(2);
});
it('never summarizes after the target is deleted', async()=>{
  const envs=await setup(); await env.DB.prepare("DELETE FROM items WHERE id='t'").run();
  const fetcher=vi.fn<Fetcher>(); expect(await processItem(envs,'n',fetcher)).toBe('deferred'); expect(fetcher).not.toHaveBeenCalled();
});
it('does not resolve a target after a normal summary completed', async()=>{
  const { fetchItemContent } = await import('../src/server/content');
  const envs=await setup();
  await env.DB.prepare("UPDATE items SET status='done',processed_at=1,quote_target_id=NULL,quote_pending=0,fetch_status='pending' WHERE id='n'").run();
  const post={id:'2',text:'記事',author:{name:'a',screen_name:'a'},quote:{id:'1',text:'対象',author:{name:'b',screen_name:'b'}}};
  await env.DB.prepare("INSERT INTO item_posts VALUES('1','t')").run();
  const fetcher=vi.fn<Fetcher>().mockImplementation(async input=>String(input).includes('/2/status/')?Response.json({status:post}):Response.json({code:200,status:post,thread:[]}));
  expect(await fetchItemContent(envs.DB,'n',fetcher)).toBe('done');
  expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='n'").first('quote_target_id')).toBeNull();
});
it('keeps fallback and repair with maximum input sizes within the AI budget', async()=>{
  const envs=await setup();
  await env.DB.prepare("UPDATE settings SET ai_fallback_provider='deepseek',ai_fallback_model='deepseek-flash',ai_fallback_api_key_encrypted=?").bind(await encrypt('fallback',key)).run();
  await env.DB.prepare("UPDATE items SET content_text=?,quoted_content=? WHERE id='n'").bind('新'.repeat(12000),'引'.repeat(3000)).run();
  await env.DB.batch(Array.from({length:99},(_,i)=>env.DB.prepare('INSERT INTO item_addenda(id,item_id,source_url,text,created_at) VALUES(?,?,?,?,?)').bind(`a${i}`,'t','https://example.com','情'.repeat(300),i)));
  const count=countingDb(env.DB); envs.DB=count.db;
  const fetcher=vi.fn<Fetcher>().mockResolvedValueOnce(new Response('',{status:500})).mockResolvedValueOnce(response({bad:true})).mockResolvedValueOnce(response({new_info:true,addendum:'新情報です。'}));
  expect(await processItem(envs,'n',fetcher)).toBe('done'); expect(fetcher).toHaveBeenCalledTimes(3);
  expect(count.state.queries).toBe(19); expect(count.state.maxBinds).toBe(20);
});

it('resaving an absorbed URL returns its survivor without fetching or AI', async()=>{
  const envs=await setup();
  expect(await processItem(envs,'n',vi.fn<Fetcher>().mockResolvedValue(response({new_info:true,addendum:'新情報です。'})))).toBe('done');
  const token=randomToken();
  await env.DB.prepare('INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES(?,?,?,?,?)').bind('token','test','ios',await sha256(token),Date.now()).run();
  const jobs=mockQueue(); const ctx=createExecutionContext();
  const res=await app.request('http://localhost:5173/api/ingest',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({url:'https://x.com/i/status/2'})},{...envs,JOBS:jobs,RP_ID:'localhost',APP_ORIGIN:'http://localhost:5173'},ctx);
  await waitOnExecutionContext(ctx);
  expect(await res.json()).toMatchObject({id:'t',duplicate:true}); expect(jobs.send).not.toHaveBeenCalled();
});

it.each([true, false])('preserves manual state while absorbing new_info=%s', async newInfo => {
  const bindings = await setup();
  await env.DB.prepare("INSERT INTO tags(id,name) VALUES('tag','manual')").run();
  await env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('list','L',1)").run();
  await env.DB.prepare("UPDATE items SET tags_manual=1,lists_manual=1,favorited_at=77 WHERE id='n'").run();
  await env.DB.prepare("INSERT INTO item_tags VALUES('n','tag')").run();
  await env.DB.prepare("INSERT INTO list_items VALUES('list','n','user',1),('list','t','ai',2)").run();
  expect(await processItem(bindings,'n',vi.fn<Fetcher>().mockResolvedValue(response({new_info:newInfo,addendum:newInfo?'事実':''})))).toBe('done');
  expect(await env.DB.prepare("SELECT tags_manual,lists_manual,favorited_at,read_at FROM items WHERE id='t'").first()).toEqual({tags_manual:1,lists_manual:1,favorited_at:77,read_at:newInfo?null:123});
  expect(await env.DB.prepare("SELECT tag_id FROM item_tags WHERE item_id='t'").first('tag_id')).toBe('tag');
  expect(await env.DB.prepare("SELECT added_by FROM list_items WHERE item_id='t'").first('added_by')).toBe('user');
});


it('leaves a changed target and claim state untouched by a stale result', async () => {
  await setup();
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status) VALUES('other','https://example.com/other','https://example.com/other','web','web',3,'done','done')").run();
  await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim',quote_target_id='other' WHERE id='n'").run();
  expect(await applyAddendum(env.DB,'n','t','claim',{new_info:false,addendum:''})).toBe('deferred');
  expect(await env.DB.prepare("SELECT status,ai_claim_id,quote_target_id,retry_count FROM items WHERE id='n'").first()).toEqual({status:'processing',ai_claim_id:'claim',quote_target_id:'other',retry_count:0});
});

it('blocks judgment at the addenda limit without calling AI', async () => {
  const bindings=await setup();
  await env.DB.batch(Array.from({length:100},(_,i)=>env.DB.prepare('INSERT INTO item_addenda(id,item_id,source_url,text,created_at) VALUES(?,?,?,?,?)').bind(`a${i}`,'t','https://e.test','text',i)));
  const fetcher=vi.fn<Fetcher>();
  expect(await processItem(bindings,'n',fetcher)).toBe('failed');
  expect(fetcher).not.toHaveBeenCalled();
  expect(await env.DB.prepare("SELECT status,error FROM items WHERE id='n'").first()).toEqual({status:'failed',error:'addenda_limit'});
});

it('passes all saved quote text to judgment', async () => {
  const bindings=await setup(); const body='x'.repeat(9001)+' LATE_FACT';
  await env.DB.prepare("UPDATE items SET content_text=?,quoted_content=? WHERE id='n'").bind(body,'QUOTE_LATE').run();
  const fetcher=vi.fn<Fetcher>().mockImplementation(async (_url,init)=>{ expect(String(init?.body)).toContain('LATE_FACT'); expect(String(init?.body)).toContain('QUOTE_LATE'); return response({new_info:true,addendum:'新情報'}); });
  expect(await processItem(bindings,'n',fetcher)).toBe('done');
});

it('fails oversized judgment input without calling AI or absorbing', async () => {
  const bindings=await setup();
  await env.DB.prepare("UPDATE items SET content_text=? WHERE id='n'").bind('情'.repeat(300000)).run();
  const fetcher=vi.fn<Fetcher>();
  expect(await processItem(bindings,'n',fetcher)).toBe('failed'); expect(fetcher).not.toHaveBeenCalled();
  expect(await env.DB.prepare("SELECT status,error FROM items WHERE id='n'").first()).toEqual({status:'failed',error:'ai_input_too_large'});
});


it('does not absorb when the last slot is filled during judgment', async () => {
  const bindings=await setup();
  await env.DB.batch(Array.from({length:99},(_,i)=>env.DB.prepare('INSERT INTO item_addenda(id,item_id,source_url,text,created_at) VALUES(?,?,?,?,?)').bind(`a${i}`,'t','https://e.test','text',i)));
  const fetcher=vi.fn<Fetcher>().mockImplementation(async()=>{
    await env.DB.prepare("INSERT INTO item_addenda(id,item_id,source_url,text,created_at) VALUES('race','t','https://e.test','text',100)").run();
    return response({new_info:true,addendum:'新情報'});
  });
  expect(await processItem(bindings,'n',fetcher)).toBe('deferred');
  expect(await env.DB.prepare("SELECT status FROM items WHERE id='n'").first('status')).toBe('pending');
  expect(await processItem(bindings,'n',fetcher)).toBe('failed');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT error FROM items WHERE id='n'").first('error')).toBe('addenda_limit');
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM item_addenda WHERE item_id='t'").first('n')).toBe(100);
});

it('preserves a failed judgment when merges form a cycle', async () => {
  const bindings=await setup();
  const bad=vi.fn<Fetcher>().mockResolvedValue(response({bad:true}));
  expect(await processItem(bindings,'n',bad)).toBe('retry');
  await env.DB.prepare("UPDATE items SET status='pending' WHERE id='t'").run();
  for (const [id,created] of [['c',0],['b',3]] as const) {
    const url=`https://example.com/${id}`;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key) VALUES(?,?,?,'web','web',?,'pending','done','body',?)").bind(id,url,url,created,id).run();
  }
  await env.DB.prepare("UPDATE items SET quote_target_id='b',quote_pending=1 WHERE id='c'").run();
  expect(await mergeItems(env.DB,['t','c'])).toMatchObject({kept:'c'});
  expect(await mergeItems(env.DB,['n','b'])).toMatchObject({kept:'n'});
  const ai=vi.fn<Fetcher>();
  expect(await processItem(bindings,'n',ai)).toBe('skip');
  expect(ai).not.toHaveBeenCalled();
  expect(await env.DB.prepare("SELECT quote_target_id,quote_pending,error FROM items WHERE id='n'").first()).toEqual({quote_target_id:null,quote_pending:0,error:'addendum_failed'});
  expect(await requestResummary(bindings,'n')).toEqual({error:'addendum_failed'});
});

it('keeps a lease-recovered judgment in judgment mode through a merge cycle', async () => {
  const bindings=await setup();
  const {reserveUsageResult}=await import('../src/server/ai/store');
  const {recoverProcessing}=await import('../src/server/ai/process');
  expect(await reserveUsageResult(env.DB,{id:'lease',operationId:'op',itemId:'n',provider:'openai',model:'gpt-6-luna',input:100,output:100,cost:0.001,version:0,purpose:'summary',targetId:'t'},1)).toBe('reserved');
  await recoverProcessing(env.DB,Date.now());
  await env.DB.prepare("UPDATE items SET status='pending' WHERE id='t'").run();
  for (const [id,created] of [['c',0],['b',3]] as const) {
    const url=`https://example.com/${id}`;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key) VALUES(?,?,?,'web','web',?,'pending','done','body',?)").bind(id,url,url,created,id).run();
  }
  await env.DB.prepare("UPDATE items SET quote_target_id='b',quote_pending=1 WHERE id='c'").run();
  await mergeItems(env.DB,['t','c']); await mergeItems(env.DB,['n','b']);
  const ai=vi.fn<Fetcher>(); expect(await processItem(bindings,'n',ai)).toBe('skip'); expect(ai).not.toHaveBeenCalled();
  expect(await env.DB.prepare("SELECT quote_judged,quote_target_id,error FROM items WHERE id='n'").first()).toEqual({quote_judged:1,quote_target_id:null,error:'addendum_failed'});
});

it.each([false,true])('cron handles a cycle with all judged=%s', async allJudged => {
  const bindings=await setup();
  const bad=vi.fn<Fetcher>().mockResolvedValue(response({bad:true}));
  expect(await processItem(bindings,'n',bad)).toBe('retry');
  await env.DB.prepare("UPDATE items SET status='pending',quote_target_id='n',quote_pending=1,quote_judged=? WHERE id='t'").bind(Number(allJudged)).run();
  const {dedupeSweep}=await import('../src/server/dedupe');
  const count=countingDb(env.DB); await dedupeSweep(count.db);
  expect(count.state.queries).toBeLessThanOrEqual(50); expect(count.state.maxBinds).toBeLessThanOrEqual(100);
  expect(await env.DB.prepare("SELECT quote_target_id,quote_judged FROM items WHERE id='n'").first()).toEqual({quote_target_id:'t',quote_judged:1});
  const ai=vi.fn<Fetcher>();
  if (allJudged) {
    expect((await env.DB.prepare("SELECT status,error FROM items ORDER BY id").all()).results).toEqual([{status:'failed',error:'quote_cycle'},{status:'failed',error:'quote_cycle'}]);
    expect(await requestResummary(bindings,'n')).toEqual({error:'quote_cycle'});
    expect(await processItem(bindings,'n',ai)).toBe('skip');
    expect(ai).not.toHaveBeenCalled();
  } else {
    expect(await env.DB.prepare("SELECT quote_target_id FROM items WHERE id='t'").first('quote_target_id')).toBeNull();
    ai.mockResolvedValue(response({title:'題名',points:['事実一','事実二','事実三'],summary:'概要',tags:['情報'],list_ids:[]}));
    expect(await processItem(bindings,'t',ai)).toBe('done'); expect(ai).toHaveBeenCalledTimes(1);
  }
});

it('fails closed immediately when a merge creates an all-judged cycle', async () => {
  await setup(); const bad=vi.fn<Fetcher>().mockResolvedValue(response({bad:true}));
  const bindings={...env,JOBS:mockQueue(),ENCRYPTION_KEY:key,SETUP_SECRET:'',CF_ACCOUNT_ID:'test',AI_GATEWAY_ID:'test',CF_AIG_TOKEN:'test'} as Bindings;
  expect(await processItem(bindings,'n',bad)).toBe('retry');
  await env.DB.prepare("UPDATE items SET status='pending' WHERE id='t'").run();
  for (const [id,created] of [['c',0],['b',3]] as const) {
    const url=`https://example.com/${id}`;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key) VALUES(?,?,?,'web','web',?,'pending','done','body',?)").bind(id,url,url,created,id).run();
  }
  await env.DB.prepare("UPDATE items SET quote_target_id='b',quote_pending=1,quote_judged=1 WHERE id='c'").run();
  await mergeItems(env.DB,['t','c']); await mergeItems(env.DB,['n','b']);
  expect((await env.DB.prepare("SELECT id,status,error FROM items ORDER BY id").all()).results).toEqual([{id:'c',status:'pending',error:null},{id:'n',status:'failed',error:'addendum_failed'}]);
});

it('inherits a judged loser and its attempt count when merging into an older pending item', async () => {
  const envs = await setup();
  await env.DB.prepare("UPDATE items SET quote_pending=1,quote_judged=1,retry_count=2 WHERE id='n'").run();
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key) VALUES('b','https://example.com/b','https://example.com/b','web','web',0,'pending','done','同じ内容','web:example.com/b')`).run();
  const count = countingDb(env.DB);
  expect(await mergeItems(count.db,['b','n'])).toMatchObject({kept:'b'});
  expect(count.state.queries).toBe(2); expect(count.state.maxBinds).toBe(17);
  expect(await env.DB.prepare("SELECT quote_judged,quote_pending,quote_target_id,retry_count FROM items WHERE id='b'").first()).toEqual({quote_judged:1,quote_pending:1,quote_target_id:'t',retry_count:2});
  const fetcher = vi.fn<Fetcher>().mockResolvedValue(response({bad:true}));
  expect(await processItem(envs,'b',fetcher)).toBe('failed');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT error,retry_count FROM items WHERE id='b'").first()).toEqual({error:'addendum_failed',retry_count:3});
});


it('fails closed when a judged loser has no valid dependency', async () => {
  const bindings=await setup();
  await env.DB.prepare("UPDATE items SET quote_judged=1,quote_pending=1,quote_target_id='n',retry_count=3 WHERE id='n'").run();
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,dedupe_key) VALUES('b','https://example.com/b','https://example.com/b','web','web',0,'pending','done','b')").run();
  expect(await mergeItems(env.DB,['b','n'])).toMatchObject({kept:'b'});
  expect(await env.DB.prepare("SELECT status,error,quote_judged,quote_target_id,retry_count FROM items WHERE id='b'").first()).toEqual({status:'failed',error:'addendum_failed',quote_judged:1,quote_target_id:null,retry_count:3});
  expect(await requestResummary(bindings,'b')).toEqual({error:'addendum_failed'});
  const ai=vi.fn<Fetcher>(); expect(await processItem(bindings,'b',ai)).toBe('skip'); expect(ai).not.toHaveBeenCalled();
});

it('keeps a done survivor done when a judged item is merged into it', async () => {
  const bindings=await setup();
  await env.DB.prepare("UPDATE items SET quote_judged=1,quote_pending=1,retry_count=2 WHERE id='n'").run();
  expect(await mergeItems(env.DB,['t','n'])).toMatchObject({kept:'t'});
  expect(await env.DB.prepare("SELECT status,quote_judged,retry_count FROM items WHERE id='t'").first()).toEqual({status:'done',quote_judged:1,retry_count:2});
  const ai=vi.fn<Fetcher>(); expect(await processItem(bindings,'t',ai)).toBe('skip'); expect(ai).not.toHaveBeenCalled();
});

it.each([{calls:2, retryable:1, keeperCalls:1}, {calls:4, retryable:0, keeperCalls:0}, {calls:4, retryable:1, keeperCalls:0}])('preserves spent AI capacity and terminal state across a merge: %j', async ({calls,retryable,keeperCalls}) => {
  const bindings=await setup();
  await env.DB.prepare("UPDATE items SET quote_pending=1,quote_judged=1,ai_call_count=?,ai_retryable=?,ai_runs=2,retry_count=1 WHERE id='n'").bind(calls,retryable).run();
  await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,dedupe_key,ai_call_count) VALUES('b','https://example.com/b','https://example.com/b','web','web',0,'pending','done','body','b',?)").bind(keeperCalls).run();
  expect(await mergeItems(env.DB,['b','n'])).toMatchObject({kept:'b'});
  expect(await env.DB.prepare("SELECT ai_call_count,ai_retryable,ai_runs,retry_count FROM items WHERE id='b'").first()).toEqual({ai_call_count:calls+keeperCalls,ai_retryable:retryable,ai_runs:2,retry_count:1});
  const fetcher=vi.fn<Fetcher>().mockResolvedValue(response({bad:true}));
  if (!retryable) { expect(await processItem(bindings,'b',fetcher)).toBe('skip'); expect(fetcher).not.toHaveBeenCalled(); }
  else if (calls + keeperCalls >= 4) { expect(await processItem(bindings,'b',fetcher)).toBe('failed'); expect(fetcher).not.toHaveBeenCalled(); }
  else { await processItem(bindings,'b',fetcher); await processItem(bindings,'b',fetcher); expect(fetcher).toHaveBeenCalledTimes(1); }
});

it.each([false,true])('rejects resummary of a judged done item, including merge race=%s', async race => {
  const bindings=await setup();
  await env.DB.prepare("UPDATE items SET quote_judged=1,quote_pending=1 WHERE id='n'").run();
  if (!race) await mergeItems(env.DB,['t','n']);
  else {
    const db=env.DB;
    bindings.DB={...db, prepare(sql: string) {
      const stmt=db.prepare(sql);
      if (!sql.startsWith("UPDATE items SET status='pending',retry_count=0")) return stmt;
      return { bind(...values: unknown[]) { const bound=stmt.bind(...values); return { async run() { await mergeItems(db,['t','n']); return bound.run(); } }; } } as unknown as D1PreparedStatement;
    }} as D1Database;
  }
  const {resummarizeRoutes}=await import('../src/server/ai/routes');
  const result=await resummarizeRoutes.request('http://localhost/t/resummarize',{method:'POST'},bindings);
  expect(result.status).toBe(409); expect(await result.json()).toEqual({error:'resummary_unavailable'});
  expect(await env.DB.prepare("SELECT status,quote_judged FROM items WHERE id='t'").first()).toEqual({status:'done',quote_judged:1});
  expect(bindings.JOBS.send).not.toHaveBeenCalled();
});
