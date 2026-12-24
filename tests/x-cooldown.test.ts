import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchItemContent } from '../src/server/content';
import { requeuePending, consumeJobs } from '../src/server/jobs';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { delivery, mockQueue } from './queue-mock';
import { FX_COOLDOWN_SECONDS } from '../src/server/content/x-cooldown';

const jobs = mockQueue(), origin = 'http://localhost:5173';
const bindings: Bindings = { ...env, JOBS: jobs, AI: undefined, RP_ID: 'localhost', APP_ORIGIN: origin,
  SETUP_SECRET: '', ENCRYPTION_KEY: '', CF_ACCOUNT_ID: 'fixture', AI_GATEWAY_ID: 'fixture', CF_AIG_TOKEN: 'fixture' };
async function seedX() {
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,content_text)
    VALUES('x','https://x.com/i/status/123','https://x.com/i/status/123','x','web',0,'Earlier body')`).run();
  return 'x';
}

describe('shared FxTwitter cooldown', () => {
  beforeEach(() => {
    jobs.send.mockClear(); jobs.sendBatch.mockClear();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external calls'));
  });
  afterEach(() => vi.restoreAllMocks());
  it.each([429, 503])('shares an Fx %i cooldown across X jobs, preserves attempts and existing content, and resumes after expiry', async status => {
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now);
    const id = await seedX();
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('normal-x','https://x.com/i/status/456','https://x.com/i/status/456','x','web',0)").run();
    const blocked = vi.fn<Fetcher>().mockImplementation(async () => new Response('', { status }));
    await env.DB.prepare('UPDATE items SET job_enqueued_at=? WHERE id=?').bind(now, id).run();
    const first = delivery({ type: 'fetch', itemId: id });
    await consumeJobs(first.batch, bindings, blocked);
    expect(first.message.retry).toHaveBeenCalledWith({ delaySeconds: FX_COOLDOWN_SECONDS });
    expect(blocked).toHaveBeenCalledTimes(1); // No fallback after upstream backpressure.
    expect(await env.DB.prepare('SELECT fx_cooldown_until FROM settings').first('fx_cooldown_until')).toBe(now + FX_COOLDOWN_SECONDS * 1000);
    expect(await env.DB.prepare('SELECT fetch_attempts,content_text,fetch_error FROM items WHERE id=?').bind(id).first())
      .toEqual({ fetch_attempts: 0, content_text: 'Earlier body', fetch_error: 'fx_cooldown' });
    vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
    const last = delivery({ type: 'fetch', itemId: id }, 3);
    await consumeJobs(last.batch, bindings, blocked);
    expect(last.message.retry).toHaveBeenCalledWith({ delaySeconds: FX_COOLDOWN_SECONDS - 1 });
    expect(await env.DB.prepare('SELECT job_enqueued_at FROM items WHERE id=?').bind(id).first('job_enqueued_at')).toBeNull();
    expect(await fetchItemContent(env.DB, 'normal-x', blocked)).toEqual({ retryAfterSeconds: FX_COOLDOWN_SECONDS - 1 });
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(await requeuePending(bindings)).toBe(0); // Cron also observes the shared stop.
    // Web retrieval still runs while X is stopped.
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('web','https://example.com/','https://example.com/','web','web',0)").run();
    const web = vi.fn<Fetcher>().mockResolvedValue(new Response('<p>Fixture web body</p>', { headers: { 'Content-Type': 'text/html' } }));
    expect(await fetchItemContent(env.DB, 'web', web)).toBe('done');
    expect(web).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, 'now').mockReturnValue(now + FX_COOLDOWN_SECONDS * 1000);
    expect(await requeuePending(bindings)).toBe(2);
    const success = vi.fn<Fetcher>().mockImplementation(async () => Response.json({ code: 200, thread: [], status: {
      id: '123', text: 'Resumed fixture body', author: { id: '2', name: 'Fixture', screen_name: 'example' },
    } }));
    expect(await fetchItemContent(env.DB, id, success)).toBe('done');
    expect(success).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare('SELECT fetch_attempts FROM items WHERE id=?').bind(id).first('fetch_attempts')).toBe(1);
  });
  it.each(['thread', 'ancestor'])('propagates an Fx %s cooldown without more X calls', async phase => {
    const id = await seedX();
    const post = { id: '123', text: 'Fixture body', author: { id: '2', name: 'Fixture', screen_name: 'example' },
      ...(phase === 'ancestor' ? { replying_to: { status: '122', screen_name: 'example' } } : {}) };
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(Response.json({ code: 200, status: post }));
    if (phase === 'ancestor') calls.mockResolvedValueOnce(Response.json({ code: 200, status: post, thread: [] }));
    calls.mockResolvedValueOnce(new Response('', { status: 429 }));
    expect(await fetchItemContent(env.DB, id, calls)).toEqual({ retryAfterSeconds: FX_COOLDOWN_SECONDS });
    expect(calls).toHaveBeenCalledTimes(phase === 'thread' ? 2 : 3);
    expect(await env.DB.prepare('SELECT fetch_attempts FROM items WHERE id=?').bind(id).first('fetch_attempts')).toBe(0);
  });
  it.each(['read', 'write'])('defers X without fallback or spending attempts when the cooldown %s fails', async phase => {
    const id = await seedX();
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => {
      if (sql.startsWith(phase === 'read' ? 'SELECT fx_cooldown_until' : 'UPDATE settings SET fx_cooldown_until')) throw new Error('Simulated DB outage');
      return prepare(sql);
    });
    const calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('', { status: 429 }));
    expect(await fetchItemContent(env.DB, id, calls)).toEqual({ retryAfterSeconds: FX_COOLDOWN_SECONDS });
    expect(calls).toHaveBeenCalledTimes(phase === 'read' ? 0 : 1);
    expect(await env.DB.prepare('SELECT fetch_attempts FROM items WHERE id=?').bind(id).first('fetch_attempts')).toBe(0);
  });
});
