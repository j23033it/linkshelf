import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/server';
import { aiBlockedByDedupe, dedupeSweep, mergeItems, pickKeeper } from '../src/server/dedupe';
import { mergeGroupIds } from '../src/shared/merge';
import { consumeJobs, requeuePending, runScheduled } from '../src/server/jobs';
import { processItem, saveSummary } from '../src/server/ai/process';
import { getSettings, reserveUsage } from '../src/server/ai/store';
import { encrypt, randomToken, sha256 } from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME } from '../src/server/auth/session';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { delivery, mockQueue } from './queue-mock';
import migrationSql from '../migrations/0012_dedupe.sql?raw';
import { dedupeKey } from '../src/shared/url';

const jobs = mockQueue(), origin = 'http://localhost:5173';
const key = btoa('q'.repeat(32));
const bindings: Bindings = { ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: origin,
  SETUP_SECRET: '', ENCRYPTION_KEY: key, CF_ACCOUNT_ID: 'fixture', AI_GATEWAY_ID: 'fixture', CF_AIG_TOKEN: 'fixture' };

type Extra = { kind?: 'x' | 'web'; created?: number; status?: string; fetchStatus?: string; content?: string | null;
  dedupe?: string | null; readAt?: number | null; favorite?: number | null; tagsManual?: number;
  listsManual?: number; aiClaim?: string | null; thread?: string; error?: string | null };
async function item(id: string, canonical: string, extra: Extra = {}) {
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status,content_text,
    dedupe_key,read_at,favorited_at,tags_manual,lists_manual,ai_claim_id,thread_post_ids,error)
    VALUES(?,?,?,?,'web',?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, canonical, canonical, extra.kind ?? 'web',
    extra.created ?? 100, extra.status ?? 'pending', extra.fetchStatus ?? 'pending', extra.content ?? null,
    extra.dedupe ?? null, extra.readAt ?? null, extra.favorite ?? null, extra.tagsManual ?? 0,
    extra.listsManual ?? 0, extra.aiClaim ?? null, extra.thread ?? '[]', extra.error ?? null).run();
}
async function configureAi() {
  await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model='gemini-helium',ai_thinking_level='low',ai_api_key_encrypted=?`)
    .bind(await encrypt('test-provider-key', key)).run();
}
const completion = () => Response.json({
  candidates: [{ content: { parts: [{ text: JSON.stringify({
    title: '記事の内容を表す日本語タイトルです', points: ['要点その一です', '要点その二です', '要点その三です'],
    summary: '日本語の要約本文です。', tags: ['技術'], list_ids: [],
  }) }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
});
async function bearer() {
  const token = randomToken();
  await env.DB.prepare('INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(), 'ios', 'ios', await sha256(token), Date.now()).run();
  return token;
}
async function session() {
  const token = randomToken(), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME).run();
  return `${SESSION_COOKIE}=${token}`;
}
async function save(token: string, url: string) {
  const ctx = createExecutionContext();
  const response = await app.request(`${origin}/api/ingest`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) }, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return { response, body: await response.json() as { id: string; duplicate: boolean } };
}
function xThread(currentId: string, parentId: string) {
  const author = { id: 'a', name: 'Author', screen_name: 'author' };
  const saved = { id: currentId, text: '新しい本文', author, replying_to: { status: parentId, screen_name: 'author' } };
  const parent = { id: parentId, text: '古い本文', author };
  return vi.fn<Fetcher>().mockImplementation(async input => {
    const url = String(input);
    if (url.includes(`/2/status/${currentId}`)) return Response.json({ code: 200, status: saved });
    if (url.includes(`/2/thread/${currentId}`)) return Response.json({ code: 200, status: saved, thread: [parent] });
    throw new Error('unexpected fetch');
  });
}
const ids = async () => (await env.DB.prepare('SELECT id FROM items ORDER BY id').all()).results.map(row => (row as { id: string }).id);

describe('save-time deduplication', () => {
  beforeEach(() => { jobs.send.mockClear(); jobs.sendBatch.mockClear(); });
  afterEach(() => vi.restoreAllMocks());
  it('returns the existing item for www, trailing-slash and http variants without queueing or changing state', async () => {
    const token = await bearer();
    const first = await save(token, 'https://www.example.com/path/');
    expect(first.response.status).toBe(201);
    await env.DB.prepare('UPDATE items SET read_at=123 WHERE id=?').bind(first.body.id).run();
    jobs.send.mockClear();
    for (const url of ['https://example.com/path', 'http://www.example.com/path', 'https://example.com/path/']) {
      const duplicate = await save(token, url);
      expect(duplicate.response.status).toBe(200);
      expect(duplicate.body).toMatchObject({ id: first.body.id, duplicate: true });
    }
    expect(jobs.send).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(1);
    expect(await env.DB.prepare('SELECT read_at FROM items WHERE id=?').bind(first.body.id).first('read_at')).toBe(123);
  });
  it('creates only one item when two variants are saved concurrently', async () => {
    const token = await bearer();
    const [first, second] = await Promise.all([
      save(token, 'https://example.com/path'),
      save(token, 'http://www.example.com/path/'),
    ]);
    expect([first.response.status, second.response.status].sort()).toEqual([200, 201]);
    expect(first.body.id).toBe(second.body.id);
    expect([first.body.duplicate, second.body.duplicate].sort()).toEqual([false, true]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(1);
    expect(jobs.send).toHaveBeenCalledOnce();
    expect(jobs.send).toHaveBeenCalledWith({ type: 'fetch', itemId: first.body.id });
  });
  it('records the saved X post and deduplicates another post in the same thread', async () => {
    const token = await bearer();
    const first = await save(token, 'https://x.com/old/status/10?s=20');
    expect(first.response.status).toBe(201);
    expect(await env.DB.prepare('SELECT post_id FROM item_posts WHERE item_id=?').bind(first.body.id).first('post_id')).toBe('10');
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('11',?),('12',?)").bind(first.body.id, first.body.id).run();
    jobs.send.mockClear();
    const duplicate = await save(token, 'https://fixupx.com/other/status/12');
    expect(duplicate.response.status).toBe(200);
    expect(duplicate.body).toMatchObject({ id: first.body.id, duplicate: true });
    expect(jobs.send).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(1);
  });
});

describe('fetch-time merging', () => {
  beforeEach(() => { jobs.send.mockClear(); jobs.sendBatch.mockClear(); });
  afterEach(() => vi.restoreAllMocks());
  it('merges a fetched thread sibling into the older done item and sends no AI job', async () => {
    await item('old', 'https://x.com/i/status/1', { kind: 'x', status: 'done', fetchStatus: 'done', content: '古い本文', created: 100 });
    await item('new', 'https://x.com/i/status/2', { kind: 'x', created: 200 });
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('1','old')").run();
    const { message, batch } = delivery({ type: 'fetch', itemId: 'new' });
    await consumeJobs(batch, bindings, xThread('2', '1'));
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(jobs.send).not.toHaveBeenCalled();
    expect(await ids()).toEqual(['old']);
    expect(await env.DB.prepare('SELECT content_text FROM items WHERE id=?').bind('old').first('content_text')).toBe('古い本文');
    expect((await env.DB.prepare("SELECT post_id,item_id FROM item_posts WHERE item_id='old' ORDER BY post_id").all()).results)
      .toEqual([{ post_id: '1', item_id: 'old' }, { post_id: '2', item_id: 'old' }]);
    expect(await env.DB.prepare("SELECT target_id FROM item_redirects WHERE id='new'").first('target_id')).toBe('old');
  });
  it('defers AI when an X fetch cannot merge an in-flight duplicate yet', async () => {
    await configureAi();
    await item('busy', 'https://x.com/i/status/1', { kind: 'x', status: 'done', fetchStatus: 'done',
      content: '古い本文', created: 100, aiClaim: 'active-claim' });
    await item('incoming', 'https://x.com/i/status/2', { kind: 'x', created: 200 });
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('1','busy')").run();
    const { message, batch } = delivery({ type: 'fetch', itemId: 'incoming' });
    await consumeJobs(batch, bindings, xThread('2', '1'));
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(jobs.send).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT fetch_status,job_enqueued_at FROM items WHERE id=?').bind('incoming').first())
      .toEqual({ fetch_status: 'done', job_enqueued_at: null });
    // Even with AI fully configured, the duplicate is never sent or reserved.
    const calls = vi.fn<Fetcher>().mockResolvedValue(completion());
    expect(await processItem(bindings, 'incoming', calls)).toBe('deferred');
    expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first('n')).toBe(0);
    expect((await env.DB.prepare('SELECT id FROM items ORDER BY id').all()).results).toEqual([
      { id: 'busy' }, { id: 'incoming' },
    ]);
  });
  it('keeps the fetched item when it is the survivor, merges the other, then sends AI once', async () => {
    await item('new', 'https://x.com/i/status/2', { kind: 'x', created: 100 });
    await item('other', 'https://x.com/i/status/1', { kind: 'x', created: 200 });
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('1','other')").run();
    jobs.send.mockClear();
    const { message, batch } = delivery({ type: 'fetch', itemId: 'new' });
    await consumeJobs(batch, bindings, xThread('2', '1'));
    expect(message.ack).toHaveBeenCalledOnce();
    expect(jobs.send).toHaveBeenCalledWith({ type: 'ai', itemId: 'new' });
    expect(await ids()).toEqual(['new']);
    expect((await env.DB.prepare("SELECT post_id,item_id FROM item_posts WHERE item_id='new' ORDER BY post_id").all()).results)
      .toEqual([{ post_id: '1', item_id: 'new' }, { post_id: '2', item_id: 'new' }]);
    expect(await env.DB.prepare("SELECT target_id FROM item_redirects WHERE id='other'").first('target_id')).toBe('new');
    // A late delivery for a row removed by a merge is acknowledged safely.
    const late = delivery({ type: 'ai', itemId: 'other' });
    await consumeJobs(late.batch, bindings);
    expect(late.message.ack).toHaveBeenCalledOnce();
    expect(jobs.send).toHaveBeenCalledTimes(1);
  });
});

describe('mergeItems', () => {
  afterEach(() => vi.restoreAllMocks());
  it('prefers done items, then the oldest, then id order', () => {
    expect(pickKeeper([{ id: 'b', status: 'pending', created_at: 1 }, { id: 'a', status: 'done', created_at: 9 }]).id).toBe('a');
    expect(pickKeeper([{ id: 'b', status: 'pending', created_at: 1 }, { id: 'a', status: 'pending', created_at: 1 }]).id).toBe('a');
    expect(pickKeeper([{ id: 'b', status: 'pending', created_at: 2 }, { id: 'a', status: 'pending', created_at: 1 }]).id).toBe('a');
  });
  it.each([{ fetchStatus: 'fetching' }, { aiClaim: 'claim' }])('skips a group with in-flight work: %o', async extra => {
    await item('a', 'https://example.com/a', { created: 1 });
    await item('b', 'https://example.com/b', { created: 2, ...extra });
    expect(await mergeItems(env.DB, ['a', 'b'])).toBeNull();
    expect(await ids()).toEqual(['a', 'b']);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_redirects').first('n')).toBe(0);
  });
  it('does nothing when a claim is taken after the initial selection', async () => {
    await item('a', 'https://example.com/a', { created: 1 });
    await item('b', 'https://example.com/b', { created: 2 });
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await env.DB.prepare("UPDATE items SET ai_claim_id='late' WHERE id='b'").run();
      return batch(statements);
    });
    expect(await mergeItems(env.DB, ['a', 'b'])).toBeNull();
    expect(await ids()).toEqual(['a', 'b']);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_redirects').first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_posts').first('n')).toBe(0);
  });
  it('does not merge a group that still has a staged import and keeps its list membership until release', async () => {
    await env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('imported','Imported',0)").run();
    await item('a', 'https://example.com/a', { created: 1, status: 'done', dedupe: 'web:example.com/shared' });
    await item('b', 'https://example.com/b', { created: 2, dedupe: 'web:example.com/shared', error: 'karakeep_import_staged' });
    await env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) VALUES('imported','b','user',0)").run();
    expect(await mergeItems(env.DB, ['a', 'b'])).toBeNull();
    expect(await ids()).toEqual(['a', 'b']);
    expect((await env.DB.prepare('SELECT list_id,item_id FROM list_items').all()).results)
      .toEqual([{ list_id: 'imported', item_id: 'b' }]);
    // The final import statement releases staged rows; only then may they merge.
    await env.DB.prepare("UPDATE items SET error=NULL WHERE id='b'").run();
    expect(await mergeItems(env.DB, ['a', 'b'])).toEqual({ kept: 'a', merged: 1 });
    expect(await ids()).toEqual(['a']);
    expect((await env.DB.prepare('SELECT list_id,item_id FROM list_items').all()).results)
      .toEqual([{ list_id: 'imported', item_id: 'a' }]);
  });
  it('does nothing when an item becomes staged after the initial selection', async () => {
    await item('a', 'https://example.com/a', { created: 1 });
    await item('b', 'https://example.com/b', { created: 2 });
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await env.DB.prepare("UPDATE items SET error='karakeep_import_staged' WHERE id='b'").run();
      return batch(statements);
    });
    expect(await mergeItems(env.DB, ['a', 'b'])).toBeNull();
    expect(await ids()).toEqual(['a', 'b']);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_redirects').first('n')).toBe(0);
  });
  it('does nothing when the keeper status changes before the batch', async () => {
    await item('keep', 'https://example.com/keep', { created: 1, status: 'failed' });
    await item('lose', 'https://example.com/lose', { created: 2, status: 'failed' });
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await env.DB.prepare("UPDATE items SET status='pending' WHERE id='keep'").run();
      return batch(statements);
    });
    expect(await mergeItems(env.DB, ['keep', 'lose'])).toBeNull();
    expect(await ids()).toEqual(['keep', 'lose']);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM item_redirects').first('n')).toBe(0);
  });
  it('keeps favorite, manual tags and manual lists changed before the batch', async () => {
    await item('keep', 'https://example.com/keep', { status: 'done', created: 10 });
    await item('lose', 'https://example.com/lose', { created: 20, favorite: 20 });
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await env.DB.prepare(`UPDATE items SET favorited_at=999,tags_manual=1,lists_manual=1 WHERE id='keep'`).run();
      return batch(statements);
    });
    expect(await mergeItems(env.DB, ['keep', 'lose'])).toEqual({ kept: 'keep', merged: 1 });
    expect(await env.DB.prepare('SELECT favorited_at,tags_manual,lists_manual FROM items WHERE id=?').bind('keep').first())
      .toEqual({ favorited_at: 999, tags_manual: 1, lists_manual: 1 });
  });
  it('keeps a manual list membership over an AI one and protects it from saveSummary', async () => {
    await env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('shared','Shared',0),('ai-only','AI',0)").run();
    await item('keep', 'https://example.com/keep', { status: 'done', created: 10 });
    await item('lose', 'https://example.com/lose', { created: 20, listsManual: 1 });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) VALUES('shared','keep','ai',0),('shared','lose','user',0),('ai-only','lose','user',0)"),
    ]);
    expect(await mergeItems(env.DB, ['keep', 'lose'])).toEqual({ kept: 'keep', merged: 1 });
    expect((await env.DB.prepare("SELECT list_id,added_by FROM list_items WHERE item_id='keep' ORDER BY list_id").all()).results)
      .toEqual([{ list_id: 'ai-only', added_by: 'user' }, { list_id: 'shared', added_by: 'user' }]);
    expect(await env.DB.prepare("SELECT lists_manual FROM items WHERE id='keep'").first('lists_manual')).toBe(1);
    await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim' WHERE id='keep'").run();
    await saveSummary(env.DB, 'keep', 'claim', { title: 'タイトル', points: ['要点'], summary: '要約',
      tags: [], list_ids: ['shared'] });
    expect((await env.DB.prepare("SELECT list_id,added_by FROM list_items WHERE item_id='keep' ORDER BY list_id").all()).results)
      .toEqual([{ list_id: 'ai-only', added_by: 'user' }, { list_id: 'shared', added_by: 'user' }]);
  });
  it('inherits dates, unread state, manual tags, user lists, posts and redirects', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tags(id,name) VALUES('tk','Keeper'),('t1','Manual'),('t2','AI')"),
      env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES('lk','Keep',0),('lu1','User1',0),('lu2','User2',0),('la','AI',0)"),
    ]);
    await item('keep', 'https://example.com/keep', { status: 'done', created: 100, readAt: 10 });
    await item('lose1', 'https://example.com/lose1', { created: 50, readAt: null, favorite: 20, tagsManual: 1 });
    await item('lose2', 'https://example.com/lose2', { created: 300, readAt: 30, favorite: 40 });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('keep','tk'),('lose1','t1'),('lose2','t2')"),
      env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) VALUES('lk','keep','ai',0),('la','lose1','ai',0),('lu1','lose1','user',0),('lu2','lose2','user',0)"),
      env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('p1','lose1'),('p2','lose2')"),
      env.DB.prepare("INSERT INTO item_redirects(id,target_id,created_at) VALUES('old','lose2',0)"),
      env.DB.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at)
        VALUES('u1','lose1','openai','gpt-6-luna',10,10,0.01,0)`),
    ]);
    expect(await mergeItems(env.DB, ['keep', 'lose1', 'lose2'])).toEqual({ kept: 'keep', merged: 2 });
    expect(await env.DB.prepare('SELECT created_at,favorited_at,read_at,tags_manual,dedupe_key FROM items WHERE id=?').bind('keep').first())
      .toEqual({ created_at: 50, favorited_at: 20, read_at: null, tags_manual: 1, dedupe_key: 'web:example.com/keep' });
    expect((await env.DB.prepare("SELECT t.name FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id='keep' ORDER BY t.name").all()).results)
      .toEqual([{ name: 'Keeper' }, { name: 'Manual' }]);
    expect((await env.DB.prepare("SELECT list_id,added_by FROM list_items WHERE item_id='keep' ORDER BY list_id").all()).results)
      .toEqual([{ list_id: 'lk', added_by: 'ai' }, { list_id: 'lu1', added_by: 'user' }, { list_id: 'lu2', added_by: 'user' }]);
    expect((await env.DB.prepare("SELECT post_id,item_id FROM item_posts WHERE item_id='keep' ORDER BY post_id").all()).results)
      .toEqual([{ post_id: 'p1', item_id: 'keep' }, { post_id: 'p2', item_id: 'keep' }]);
    expect((await env.DB.prepare('SELECT id,target_id FROM item_redirects ORDER BY id').all()).results)
      .toEqual([{ id: 'lose1', target_id: 'keep' }, { id: 'lose2', target_id: 'keep' }, { id: 'old', target_id: 'keep' }]);
    expect(await env.DB.prepare("SELECT item_id FROM ai_usage WHERE id='u1'").first('item_id')).toBeNull();
    expect(await ids()).toEqual(['keep']);
  });
});

it('unions 10000 linked members in linear time', () => {
  const groups = Array.from({ length: 9999 }, (_, i) => [String(i), String(i + 1)]);
  const start = performance.now();
  expect(mergeGroupIds(groups)[0]).toHaveLength(10000);
  expect(performance.now() - start).toBeLessThan(50);
});

describe('dedupeSweep', () => {
  it('skips a 60-item component and keeps it blocked from AI', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 60; i++) await item('large' + i, `https://example.com/${i}`, { dedupe: 'same', fetchStatus: 'done' });
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 0, merged: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(60);
    expect(await aiBlockedByDedupe(env.DB, 'large0')).toBe(true);
    expect(warn).toHaveBeenCalledWith('dedupe_sweep_too_large: 1');
    warn.mockRestore();
  });
  it('merges an independent pair while an oversized group remains blocked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 51; i++) await item('large' + i, `https://example.com/large${i}`, { dedupe: 'same', fetchStatus: 'done' });
    await item('pair1', 'https://example.com/pair1', { dedupe: 'pair', fetchStatus: 'done' });
    await item('pair2', 'https://example.com/pair2', { dedupe: 'pair', fetchStatus: 'done' });
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 0, merged: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE dedupe_key='same'").first('n')).toBe(51);
    expect(await aiBlockedByDedupe(env.DB, 'large0')).toBe(true);
  });
  it('blocks groups indirectly connected to an oversized relation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 51; i++) await item('large' + i, `https://example.com/large${i}`, { dedupe: 'large', fetchStatus: 'done' });
    await item('bridge', 'https://example.com/bridge', { dedupe: 'bridge', fetchStatus: 'done' });
    await item('end', 'https://example.com/end', { dedupe: 'bridge', fetchStatus: 'done' });
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('link','large0'),('link','bridge')").run();
    await item('pair1', 'https://example.com/pair1', { dedupe: 'pair', fetchStatus: 'done' });
    await item('pair2', 'https://example.com/pair2', { dedupe: 'pair', fetchStatus: 'done' });
    expect((await dedupeSweep(env.DB)).merged).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE dedupe_key='bridge'").first('n')).toBe(2);
  });
  beforeEach(() => { jobs.send.mockClear(); jobs.sendBatch.mockClear(); });
  afterEach(() => vi.restoreAllMocks());
  it('never sends keyless duplicates to AI until the sweep fills dedupe_key and merges them', async () => {
    await configureAi();
    await item('a', 'https://example.com/a', { created: 1, fetchStatus: 'done', content: '本文です。' });
    await item('b', 'https://example.com/b', { created: 2, fetchStatus: 'done', content: '本文です。' });
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('p','a'),('p','b')").run();
    const calls = vi.fn<Fetcher>();
    expect(await processItem(bindings, 'a', calls)).toBe('deferred');
    expect(await processItem(bindings, 'b', calls)).toBe('deferred');
    const settings = (await getSettings(env.DB))!;
    expect(await reserveUsage(env.DB, { id: 'keyless', operationId: 'keyless', itemId: 'a',
      model: 'gemini-helium', input: 100, output: 100, cost: 0.001, version: settings.ai_config_version, purpose: 'summary' })).toBe(false);
    expect(await requeuePending(bindings)).toBe(0);
    expect(jobs.sendBatch).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first('n')).toBe(0);
    // Cron backfills both keys, merges the post group, then queues only the survivor.
    await runScheduled(bindings);
    expect(await ids()).toEqual(['a']);
    expect(jobs.sendBatch).toHaveBeenCalledTimes(2);
    expect(Array.from(jobs.sendBatch.mock.calls[0][0] as Iterable<{ body: { itemId: string } }>)
      .map(job => job.body.itemId)).toEqual(['a']);
  });
  it('backfills at most 100 keys per run and converges', async () => {
    for (let i = 0; i < 105; i++) await item(`n${String(i).padStart(3, '0')}`, `https://example.com/p${i}`, { created: i });
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 100, merged: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE dedupe_key IS NULL').first('n')).toBe(5);
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 5, merged: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items WHERE dedupe_key IS NULL').first('n')).toBe(0);
    expect(await env.DB.prepare("SELECT dedupe_key FROM items WHERE id='n000'").first('dedupe_key')).toBe('web:example.com/p0');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(105);
  });
  it('merges at most 10 key groups per run and finishes on later runs', async () => {
    for (let group = 0; group < 12; group++)
      for (const suffix of ['a', 'b']) await item(`g${group}${suffix}`, `https://example.com/${group}${suffix}`,
        { dedupe: `web:k${group}`, created: group });
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 0, merged: 10 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(14);
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 0, merged: 2 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(12);
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 0, merged: 0 });
  });
  it('never sends duplicate members to AI, including groups beyond the merge limit', async () => {
    await configureAi();
    for (let group = 0; group < 11; group++) {
      for (const suffix of ['a', 'b']) {
        await item(`g${group}${suffix}`, `https://example.com/${group}${suffix}`, {
          dedupe: `web:dup${group}`, created: group * 10 + (suffix === 'a' ? 0 : 1),
          fetchStatus: 'done', content: '本文です。',
        });
      }
    }
    expect(await requeuePending(bindings)).toBe(0);
    expect(jobs.sendBatch).not.toHaveBeenCalled();
    // The first sweep merges 10 groups; only their survivors are AI candidates.
    await runScheduled(bindings);
    expect(jobs.sendBatch).toHaveBeenCalledTimes(2);
    expect(Array.from(jobs.sendBatch.mock.calls[0][0] as Iterable<{ body: { itemId: string } }>)
      .map(job => job.body.itemId).sort())
      .toEqual(Array.from({ length: 10 }, (_, group) => `g${group}a`));
    // The 11th pair is merged next, and its survivor is then eligible.
    await runScheduled(bindings);
    expect(jobs.sendBatch).toHaveBeenCalledWith([{ body: { type: 'ai', itemId: 'g10a' } }]);
  });
  it('merges overlapping key and post relations as one component in a single sweep', async () => {
    await item('a', 'https://example.com/a', { created: 1, status: 'done', fetchStatus: 'done', dedupe: 'web:shared' });
    await item('b', 'https://example.com/b', { created: 2, dedupe: 'web:shared' });
    await item('c', 'https://example.com/c', { created: 3, dedupe: 'web:c' });
    await env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('p','b'),('p','c')").run();
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 0, merged: 1 });
    expect(await ids()).toEqual(['a']);
    expect((await env.DB.prepare('SELECT post_id,item_id FROM item_posts').all()).results)
      .toEqual([{ post_id: 'p', item_id: 'a' }]);
    expect((await env.DB.prepare('SELECT id,target_id FROM item_redirects ORDER BY id').all()).results)
      .toEqual([{ id: 'b', target_id: 'a' }, { id: 'c', target_id: 'a' }]);
  });
  it('merges items sharing a thread post ID', async () => {
    await item('pa', 'https://x.com/i/status/10', { kind: 'x', created: 1 });
    await item('pb', 'https://x.com/i/status/11', { kind: 'x', created: 2 });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('5','pa')"),
      env.DB.prepare("INSERT INTO item_posts(post_id,item_id) VALUES('5','pb')"),
    ]);
    expect(await dedupeSweep(env.DB)).toEqual({ backfilled: 2, merged: 1 });
    expect(await ids()).toEqual(['pa']);
    expect(await env.DB.prepare("SELECT target_id FROM item_redirects WHERE id='pb'").first('target_id')).toBe('pa');
  });
});

describe('dedupe migration and merged detail', () => {
  afterEach(() => vi.restoreAllMocks());
  it('backfills existing rows with the same keys as dedupeKey()', async () => {
    const urls = [
      'https://example.com',
      'https://example.com/',
      'https://www.example.com/path/',
      'https://example.com/path',
      'https://example.com:8443/Article/?b=2&a=1',
      'https://example.com/path?a=%2F&a=1',
      'https://example.com/path?q=xxxxxxxxxx',
      'https://example.com?x=1',
      'https://example.com/?x=1',
      'https://www.example.com:8080/path/?q=1&b=2',
      'https://xn--bcher-kva.example/%C3%A4',
      'https://xn--r8jz45g.xn--zckzah/%E3%83%91%E3%82%B9',
      'https://example.com/a%2Fb/',
      'https://example.com/foo//',
      'https://x.com/i/status/123',
      'https://x.com/i/status/000123/',
      'https://x.com/i/status/1999999999999999999',
      'https://x.com/i/status/0',
      'https://x.com/user/status/123',
    ];
    for (const [index, url] of urls.entries()) await item(`m${index}`, url, { dedupe: null });
    const statements = migrationSql.replace(/--[^\n]*/g, '').split(';').map(sql => sql.trim()).filter(Boolean);
    const update = statements.find(sql => sql.startsWith('WITH') && sql.includes('UPDATE items SET dedupe_key'));
    expect(update).toBeTruthy();
    await env.DB.prepare(update!).run();
    const rows = (await env.DB.prepare('SELECT canonical_url,dedupe_key FROM items').all())
      .results as { canonical_url: string; dedupe_key: string | null }[];
    expect(rows).toHaveLength(urls.length);
    for (const row of rows) expect(row.dedupe_key).toBe(dedupeKey(row.canonical_url));
  });
  it('backfills item_posts from X canonical URLs and thread IDs only', async () => {
    await item('x1', 'https://x.com/i/status/777', { kind: 'x', thread: '["778","779"]' });
    await item('x2', 'https://x.com/i/status/888', { kind: 'x', thread: '[]' });
    await item('web', 'https://example.com/x', { kind: 'web', thread: '["999"]' });
    await item('bad', 'https://x.com/i/status/999', { kind: 'x', thread: 'not json' });
    const statements = migrationSql.replace(/--[^\n]*/g, '').split(';').map(sql => sql.trim())
      .filter(sql => sql.startsWith('INSERT'));
    for (const sql of statements) await env.DB.prepare(sql).run();
    expect((await env.DB.prepare('SELECT post_id,item_id FROM item_posts ORDER BY post_id').all()).results).toEqual([
      { post_id: '777', item_id: 'x1' }, { post_id: '778', item_id: 'x1' }, { post_id: '779', item_id: 'x1' },
      { post_id: '888', item_id: 'x2' }, { post_id: '999', item_id: 'bad' },
    ]);
  });
  it('returns merged_into for a missing item that was merged', async () => {
    await item('keep', 'https://example.com/keep', { status: 'done', created: 1 });
    await env.DB.prepare("INSERT INTO item_redirects(id,target_id,created_at) VALUES('gone','keep',0)").run();
    const cookie = await session();
    const merged = await app.request(`${origin}/api/items/gone`, { headers: { Cookie: cookie } }, bindings);
    expect(merged.status).toBe(404);
    expect(await merged.json()).toEqual({ error: 'not_found', merged_into: 'keep' });
    const missing = await app.request(`${origin}/api/items/missing`, { headers: { Cookie: cookie } }, bindings);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
  });
});

it('does not starve an independent pair behind a 61-item hub component', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await item('hub', 'https://example.com/hub', { dedupe: 'hub', fetchStatus: 'done' });
  for (let g = 0; g < 10; g++) {
    await env.DB.prepare('INSERT INTO item_posts(post_id,item_id) VALUES(?,?)').bind(`a${g}`, 'hub').run();
    for (let i = 0; i < 6; i++) {
      const id = `h${g}-${i}`;
      await item(id, `https://example.com/${id}`, { dedupe: id, fetchStatus: 'done' });
      await env.DB.prepare('INSERT INTO item_posts(post_id,item_id) VALUES(?,?)').bind(`a${g}`, id).run();
    }
  }
  for (const id of ['pair1', 'pair2']) {
    await item(id, `https://example.com/${id}`, { dedupe: id, fetchStatus: 'done' });
    await env.DB.prepare('INSERT INTO item_posts(post_id,item_id) VALUES(?,?)').bind('zpair', id).run();
  }
  expect((await dedupeSweep(env.DB)).merged).toBe(1);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(62);
  expect(await aiBlockedByDedupe(env.DB, 'hub')).toBe(true);
  vi.restoreAllMocks();
});

it('fails closed when the relation safety limit is reached', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<3999)
    INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key)
    SELECT printf('r%d',x),printf('https://example.com/%d',x),printf('https://example.com/%d',x),
      'web','web',x,printf('k%d',x/2) FROM n`).run();
  expect((await dedupeSweep(env.DB)).merged).toBe(0);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(4000);
  expect(warn).toHaveBeenCalledWith('dedupe_sweep_relation_limit: 2000');
  vi.restoreAllMocks();
});
