import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeJobs, enqueueJob, QUEUE_RETENTION_MS, requeuePending, REQUEUE_LIMIT, runScheduled } from '../src/server/jobs';
import { AI_LEASE_MS, processItem } from '../src/server/ai/process';
import { reserveUsage } from '../src/server/ai/store';
import { encrypt } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { dedupeKey } from '../src/shared/url';
import { delivery, mockQueue } from './queue-mock';

const key = btoa('q'.repeat(32)), jobs = mockQueue();
const bindings: Bindings = { ...env, JOBS: jobs, AI: undefined, RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173',
  SETUP_SECRET: '', ENCRYPTION_KEY: key, CF_AIG_TOKEN: 'test-token', CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway' };
const completion = () => Response.json({
  candidates: [{ content: { parts: [{ text: JSON.stringify({ title: '記事の内容を表す日本語タイトルです',
    points: ['要点その一です', '要点その二です', '要点その三です'], summary: '日本語の要約本文です。', tags: ['技術'], list_ids: [] }) }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
});
const row = (id: string) => env.DB.prepare('SELECT * FROM items WHERE id=?').bind(id).first();
async function item(id: string, fetched = true, source = 'web') {
  const url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,fetch_status,content_text,created_at,dedupe_key)
    VALUES(?,?,?,'web',?,?,?,0,?)`).bind(id, url, url, source,
      fetched ? 'done' : 'pending', fetched ? '日本語の本文です。' : null, dedupeKey(url)).run();
  return id;
}
async function configure() {
  await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model='gemini-helium',ai_thinking_level='low',ai_api_key_encrypted=?`).bind(await encrypt('test-provider-key', key)).run();
}
describe('queue consumers and durable backlog recovery', () => {
  beforeEach(async () => {
    jobs.send.mockClear(); jobs.sendBatch.mockClear();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External calls disabled'));
    await configure();
  });
  afterEach(() => vi.restoreAllMocks());
  it.each(['cost_limit', 'gateway_429', 'usage_unrecognized', 'configuration', 'daily'] as const)
  ('sends no messages across repeated Cron runs when AI is blocked by %s and no fetch work remains', async reason => {
    await item('blocked');
    if (reason === 'cost_limit' || reason === 'gateway_429' || reason === 'usage_unrecognized') {
      await env.DB.prepare('UPDATE settings SET ai_paused=1,ai_pause_reason=?').bind(reason).run();
    } else if (reason === 'configuration') await env.DB.prepare('UPDATE settings SET ai_api_key_encrypted=NULL').run();
    else {
      await item('used');
      await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
      expect(await reserveUsage(env.DB, { id: 'daily-used', operationId: 'daily-used', itemId: 'used',
        model: 'gemini-helium', input: 100, output: 100, cost: 0.001, version: 0, purpose: 'summary' })).toBe(true);
      await env.DB.prepare(`UPDATE items SET status='done',ai_claim_id=NULL,ai_started_at=NULL WHERE id='used'`).run();
    }
    for (let i = 0; i < 5; i++) expect(await requeuePending(bindings)).toBe(0);
    expect(jobs.send).not.toHaveBeenCalled(); expect(jobs.sendBatch).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['cost_limit', 'gateway_429', 'usage_unrecognized'] as const)('permits the first karakeep run during %s only for cost_limit', async reason => {
    await item('first-import', true, 'karakeep'); await item('later-import', true, 'karakeep');
    await env.DB.prepare(`UPDATE items SET ai_runs=1 WHERE id='later-import'`).run();
    await env.DB.prepare('UPDATE settings SET ai_paused=1,ai_pause_reason=?,daily_limit=0,cost_limit_1h=0,cost_limit_24h=0').bind(reason).run();
    expect(await requeuePending(bindings)).toBe(reason === 'cost_limit' ? 1 : 0);
    if (reason === 'cost_limit') expect(jobs.sendBatch).toHaveBeenCalledExactlyOnceWith([{ body: { type: 'ai', itemId: 'first-import' } }]);
    else expect(jobs.sendBatch).not.toHaveBeenCalled();
    expect(jobs.send).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['fetch', 'ai'] as const)('sends %s only after atomically claiming an empty or 24-hour-old enqueue timestamp', async type => {
    const id = await item(`enqueue-${type}`, type === 'ai');
    await Promise.all(Array.from({ length: 5 }, () => enqueueJob(bindings, { type, itemId: id })));
    expect(jobs.send).toHaveBeenCalledOnce();
    const now = Date.now();
    await env.DB.prepare('UPDATE items SET job_enqueued_at=? WHERE id=?').bind(now - QUEUE_RETENTION_MS + 1, id).run();
    expect(await requeuePending(bindings, 100, now)).toBe(0);
    expect(jobs.sendBatch).not.toHaveBeenCalled();
    // Fix Date.now at the boundary so the direct producer uses the same window.
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await enqueueJob(bindings, { type, itemId: id }); expect(jobs.send).toHaveBeenCalledOnce();
    await env.DB.prepare('UPDATE items SET job_enqueued_at=? WHERE id=?').bind(now - QUEUE_RETENTION_MS, id).run();
    await enqueueJob(bindings, { type, itemId: id }); expect(jobs.send).toHaveBeenCalledTimes(2);
    expect(await requeuePending(bindings, 100, now)).toBe(0);
  });
  it('retries empty HTML fallback after a converter outage, recovers on success, and never exceeds three attempts', async () => {
    const id = await item('markdown-outage', false);
    const toMarkdown = vi.fn<Ai['toMarkdown']>().mockRejectedValue(new Error('temporary converter outage'));
    const local = { ...bindings, AI: { toMarkdown } };
    // More than the 32 fallback events before any body text reproduces html_parse_limit.
    const calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('<html><body>' + '<div></div>'.repeat(80) + '<p>後半の本文</p></body></html>', { headers: { 'Content-Type': 'text/html' } }));
    const first = delivery({ type: 'fetch', itemId: id });
    await enqueueJob(local, first.message.body);
    const enqueuedAt = (await row(id))!.job_enqueued_at;
    await consumeJobs(first.batch, local, calls);
    expect(first.message.retry).toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ fetch_error: 'markdown_failed', fetch_retryable: 1, fetch_attempts: 1, job_enqueued_at: enqueuedAt });
    expect(await requeuePending(local)).toBe(0);
    await enqueueJob(local, first.message.body);
    expect(jobs.send).toHaveBeenCalledOnce(); expect(jobs.sendBatch).not.toHaveBeenCalled();
    toMarkdown.mockResolvedValueOnce({ id: 'ok', name: 'page', mimeType: 'text/html', format: 'markdown', data: '復旧後の本文です。', tokens: 10 });
    await consumeJobs(delivery({ type: 'fetch', itemId: id }, 2).batch, local, calls);
    expect(await row(id)).toMatchObject({ fetch_status: 'done', fetch_attempts: 2, content_text: '復旧後の本文です。' });
    const exhausted = await item('markdown-exhausted', false);
    await enqueueJob(local, { type: 'fetch', itemId: exhausted });
    for (let i = 1; i <= 3; i++) {
      const next = delivery({ type: 'fetch', itemId: exhausted }, i);
      await consumeJobs(next.batch, local, calls);
      if (i < 3) {
        expect(next.message.retry).toHaveBeenCalled();
        expect((await row(exhausted))!.job_enqueued_at).not.toBeNull();
        expect(await requeuePending(local)).toBe(0);
      }
      else { expect(next.message.ack).toHaveBeenCalled(); expect(next.message.retry).not.toHaveBeenCalled(); }
    }
    await consumeJobs(delivery({ type: 'fetch', itemId: exhausted }).batch, local, calls);
    expect(await row(exhausted)).toMatchObject({ fetch_attempts: 3, fetch_status: 'failed', job_enqueued_at: null });
    expect(toMarkdown).toHaveBeenCalledTimes(5);
  });
  it('releases a fetch marker when its last Queue delivery will be discarded, even before the item ceiling', async () => {
    const id = await item('last-delivery', false);
    await enqueueJob(bindings, { type: 'fetch', itemId: id });
    const { message, batch } = delivery({ type: 'fetch', itemId: id }, 3);
    await consumeJobs(batch, bindings, vi.fn<Fetcher>().mockResolvedValue(new Response('', { status: 503 })));
    expect(message.retry).toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ fetch_attempts: 1, job_enqueued_at: null });
    expect(await requeuePending(bindings)).toBe(1);
  });
  it.each([1, 3])('retains an unexpected-error marker until its final Queue delivery (attempt %i)', async attempts => {
    const id = await item('unexpected', false);
    await enqueueJob(bindings, { type: 'fetch', itemId: id });
    const { message, batch } = delivery({ type: 'fetch', itemId: id }, attempts);
    vi.spyOn(env.DB, 'prepare').mockImplementationOnce(() => { throw new Error('temporary DB outage'); });
    await consumeJobs(batch, bindings);
    expect(message.retry).toHaveBeenCalled();
    if (attempts < 3) {
      expect((await row(id))!.job_enqueued_at).not.toBeNull();
      expect(await requeuePending(bindings)).toBe(0);
    } else {
      expect(await row(id)).toMatchObject({ job_enqueued_at: null });
      expect(await requeuePending(bindings)).toBe(1);
    }
  });
  it('fetches in one invocation and sends AI to a separate one; ignores completed fetch duplicates', async () => {
    const id = await item('fetch', false), { message, batch } = delivery({ type: 'fetch', itemId: id });
    const calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('<p>本文です</p>', { headers: { 'Content-Type': 'text/html' } }));
    await consumeJobs(batch, bindings, calls);
    expect(calls).toHaveBeenCalledTimes(1); expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled();
    expect(jobs.send).toHaveBeenCalledWith({ type: 'ai', itemId: id });
    expect(await row(id)).toMatchObject({ fetch_status: 'done', status: 'pending', ai_runs: 0 });
    await consumeJobs(delivery({ type: 'fetch', itemId: id }).batch, bindings, calls);
    expect(calls).toHaveBeenCalledTimes(1); expect(jobs.send).toHaveBeenCalledTimes(1);
    await consumeJobs(delivery({ type: 'ai', itemId: id }).batch, bindings, vi.fn<Fetcher>().mockImplementation(async () => completion()));
    expect(await row(id)).toMatchObject({ status: 'done' });
  });
  it('keeps AI claims authoritative across concurrent duplicate deliveries', async () => {
    const id = await item('duplicate'), a = delivery({ type: 'ai', itemId: id }), b = delivery({ type: 'ai', itemId: id });
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion());
    await Promise.all([consumeJobs(a.batch, bindings, calls), consumeJobs(b.batch, bindings, calls)]);
    expect(calls).toHaveBeenCalledOnce(); expect(a.message.ack).toHaveBeenCalledOnce(); expect(b.message.ack).toHaveBeenCalledOnce();
    expect(await row(id)).toMatchObject({ status: 'done', ai_runs: 1 });
  });
  it('claims concurrent fetch deliveries once and emits only one AI follow-up', async () => {
    const id = await item('duplicate-fetch', false);
    const calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('<p>本文です</p>', { headers: { 'Content-Type': 'text/html' } }));
    await Promise.all(Array.from({ length: 3 }, () => consumeJobs(delivery({ type: 'fetch', itemId: id }).batch, bindings, calls)));
    expect(calls).toHaveBeenCalledOnce(); expect(jobs.send).toHaveBeenCalledOnce();
    expect(await row(id)).toMatchObject({ fetch_attempts: 1, fetch_status: 'done' });
  });
  it.each(['fetch', 'ai'] as const)('delays transient %s failures and acks at the per-item three-attempt ceiling', async type => {
    const id = await item(type, type === 'ai'), calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('', { status: 503 }));
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { message, batch } = delivery({ type, itemId: id }, attempt);
      await consumeJobs(batch, bindings, calls);
      if (attempt < 3) { expect(message.retry).toHaveBeenCalledWith({ delaySeconds: attempt * 60 }); expect(message.ack).not.toHaveBeenCalled(); }
      else { expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled(); }
    }
    await consumeJobs(delivery({ type, itemId: id }).batch, bindings, calls);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(await row(id)).toMatchObject(type === 'ai' ? { status: 'failed', retry_count: 3 } : { fetch_status: 'failed', fetch_attempts: 3 });
  });
  it.each(['fetch', 'ai'] as const)('acks permanent %s errors and excludes them from backstop selection', async type => {
    const id = await item(type, type === 'ai'), { message, batch } = delivery({ type, itemId: id });
    await consumeJobs(batch, bindings, vi.fn<Fetcher>().mockImplementation(async () => new Response('', { status: 404 })));
    expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject(type === 'ai' ? { status: 'failed', ai_retryable: 0 } : { fetch_status: 'failed', fetch_retryable: 0 });
    expect(await requeuePending(bindings)).toBe(0);
  });
  it.each(['pause', 'daily', 'configuration'] as const)('acks %s deferrals but retains pending work without spending attempts', async reason => {
    const id = await item(reason);
    await env.DB.prepare('UPDATE items SET job_enqueued_at=? WHERE id=?').bind(Date.now(), id).run();
    if (reason === 'pause') await env.DB.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason='gateway_429'`).run();
    if (reason === 'daily') await env.DB.prepare('UPDATE settings SET daily_limit=0').run();
    if (reason === 'configuration') await env.DB.prepare('UPDATE settings SET ai_api_key_encrypted=NULL').run();
    const { message, batch } = delivery({ type: 'ai', itemId: id });
    await consumeJobs(batch, bindings);
    expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: 'pending', retry_count: 0, ai_retryable: 1, job_enqueued_at: null });
    expect(await requeuePending(bindings)).toBe(0);
  });
  it('keeps a permanently oversized first item from starving a later item', async () => {
    const first = await item('a'), second = await item('b');
    await env.DB.prepare('UPDATE items SET canonical_url=? WHERE id=?').bind('https://example.com/' + 'x'.repeat(80_000), first).run();
    expect(await processItem(bindings, first)).toBe('failed');
    expect(await row(first)).toMatchObject({ status: 'failed', ai_retryable: 0, error: 'ai_input_too_large', retry_count: 0 });
    expect(await requeuePending(bindings, 1)).toBe(1);
    expect(jobs.sendBatch).toHaveBeenCalledWith([{ body: { type: 'ai', itemId: second } }]);
  });
  it('does not select unpriced items again after configuration is repaired', async () => {
    const first = await item('unpriced'); await env.DB.prepare(`UPDATE settings SET ai_model='custom'`).run();
    await consumeJobs(delivery({ type: 'ai', itemId: first }).batch, bindings);
    expect(await row(first)).toMatchObject({ status: 'failed', ai_retryable: 0, error: 'unknown_model_price' });
    await env.DB.prepare(`UPDATE settings SET ai_model='gpt-6-luna'`).run(); await item('next');
    expect(await requeuePending(bindings)).toBe(1);
    expect(jobs.sendBatch).toHaveBeenCalledWith([{ body: { type: 'ai', itemId: 'next' } }]);
  });
  it('recovers failed sends and expired messages, while retaining recent queued work', async () => {
    await item('lost', false); await item('expired'); await item('recent');
    const now = Date.now();
    await env.DB.prepare(`UPDATE items SET job_enqueued_at=CASE id WHEN 'expired' THEN ? ELSE ? END WHERE id IN ('expired','recent')`)
      .bind(now - QUEUE_RETENTION_MS, now).run();
    jobs.send.mockRejectedValueOnce(new Error('queue down'));
    await enqueueJob(bindings, { type: 'fetch', itemId: 'lost' });
    expect(await row('lost')).toMatchObject({ job_enqueued_at: null });
    expect(await requeuePending(bindings, 100, now)).toBe(2);
    const bodies = Array.from(jobs.sendBatch.mock.calls[0][0]).map(entry => entry.body);
    expect(bodies).toEqual(expect.arrayContaining([{ type: 'fetch', itemId: 'lost' }, { type: 'ai', itemId: 'expired' }]));
    expect(fetch).not.toHaveBeenCalled();
    jobs.sendBatch.mockClear(); await runScheduled(bindings);
    expect(jobs.sendBatch.mock.calls.flatMap(([batch]) => Array.from(batch).map(entry => entry.body.type))).not.toContain('ai');
    expect(jobs.sendBatch.mock.calls.flatMap(([batch]) => Array.from(batch).map(entry => entry.body.type))).not.toContain('fetch');
  });
  it('bounds Cron sendBatch to 100 and atomically excludes other sweepers’ selected work', async () => {
    for (let i = 0; i < 103; i++) await item(String(i).padStart(3, '0'), false);
    expect(await requeuePending(bindings, 999)).toBe(REQUEUE_LIMIT);
    expect(Array.from(jobs.sendBatch.mock.calls[0][0])).toHaveLength(100);
    jobs.sendBatch.mockClear();
    expect((await Promise.all([requeuePending(bindings), requeuePending(bindings)])).sort()).toEqual([0, 3]);
    expect(jobs.sendBatch).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled();
  });
  it('unmarks only the failed batch, allowing a later tick to recover it', async () => {
    await item('a', false); await item('b', false);
    jobs.sendBatch.mockRejectedValueOnce(new Error('offline'));
    expect(await requeuePending(bindings, 1)).toBe(0); expect(await row('a')).toMatchObject({ job_enqueued_at: null });
    expect(await requeuePending(bindings)).toBe(2);
  });
  it('retries a temporary X provider outage without permanently excluding the item', async () => {
    const id = await item('x-outage', false);
    await env.DB.prepare(`UPDATE items SET kind='x',canonical_url='https://x.com/i/status/1' WHERE id=?`).bind(id).run();
    const { message, batch } = delivery({ type: 'fetch', itemId: id });
    await consumeJobs(batch, bindings, vi.fn<Fetcher>().mockRejectedValue(new Error('network failure')));
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(await row(id)).toMatchObject({ fetch_status: 'failed', fetch_attempts: 1, fetch_retryable: 1 });
  });
  it('recovers stale claims and orphan costs without processing bodies or retrying exhausted work', async () => {
    const now = Date.now(), id = await item('stale-ai');
    await reserveUsage(env.DB, { id: 'stale', operationId: 'stale', itemId: id, model: 'gemini-helium',
      input: 100, output: 100, cost: 0.01, version: 0, purpose: 'summary' }, now - AI_LEASE_MS - 1);
    await item('stale-fetch', false); await item('exhausted', false); await item('active', false);
    await env.DB.prepare(`UPDATE items SET fetch_status='fetching',fetch_attempts=CASE id WHEN 'exhausted' THEN 3 ELSE 1 END,
      fetch_attempted_at=CASE id WHEN 'active' THEN ? ELSE 0 END WHERE id IN ('stale-fetch','exhausted','active')`).bind(now).run();
    expect(await requeuePending(bindings)).toBe(2);
    expect(await row(id)).toMatchObject({ status: 'failed', retry_count: 1, ai_claim_id: null });
    expect(await row('exhausted')).toMatchObject({ fetch_status: 'failed', fetch_error: 'fetch_attempts_exhausted' });
    expect(await env.DB.prepare(`SELECT state,estimated_cost FROM ai_usage WHERE id='stale'`).first()).toEqual({ state: 'uncertain', estimated_cost: 0.01 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('picks up deferred work on the next JST day, and exempts imports only from cost/daily gates', async () => {
    const now = Date.parse('2026-10-26T14:59:59.999Z');
    await item('today'); await item('tomorrow'); await item('import', true, 'karakeep');
    await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
    await reserveUsage(env.DB, { id: 'u', operationId: 'u', itemId: 'today', model: 'gemini-helium',
      input: 100, output: 100, cost: 0.001, version: 0, purpose: 'summary' }, now);
    expect(await requeuePending(bindings, 100, now)).toBe(1);
    expect(jobs.sendBatch).toHaveBeenLastCalledWith([{ body: { type: 'ai', itemId: 'import' } }]);
    expect(await requeuePending(bindings, 100, now + 1)).toBe(1);
    expect(jobs.sendBatch).toHaveBeenLastCalledWith([{ body: { type: 'ai', itemId: 'tomorrow' } }]);
    await env.DB.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason='gateway_429'`).run();
    await item('blocked-import', true, 'karakeep'); expect(await requeuePending(bindings)).toBe(0);
  });
});
