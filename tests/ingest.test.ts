import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockQueue } from './queue-mock';
import { app } from '../src/server';
import { randomToken, sha256 } from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME } from '../src/server/auth/session';
import { fetchItemContent, MAX_FETCH_ATTEMPTS } from '../src/server/content';
import type { Bindings, TokenPurpose } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import long from './fixtures/fx-long.json';

const jobs = mockQueue();
const origin = 'http://localhost:5173';
const bindings: Bindings = { ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: origin, SETUP_SECRET: '', ENCRYPTION_KEY: '' };
const page = () => new Response('<title>Page title</title><body><article>ページの本文です。</article></body>', { headers: { 'Content-Type': 'text/html' } });
type Saved = { ok: boolean; id: string; duplicate: boolean; canonical_url: string };
async function bearer(purpose: TokenPurpose) {
  const token = randomToken();
  await env.DB.prepare('INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(), purpose, purpose, await sha256(token), Date.now()).run();
  return token;
}
async function session() {
  const token = randomToken(), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME).run();
  return `${SESSION_COOKIE}=${token}`;
}
async function request(path: string, options: { method?: string; body?: unknown; bearer?: string; cookie?: string; origin?: string; raw?: string } = {}) {
  const ctx = createExecutionContext();
  const headers = new Headers();
  if (options.bearer) headers.set('Authorization', `Bearer ${options.bearer}`);
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.origin) headers.set('Origin', options.origin);
  if (options.body !== undefined || options.raw) headers.set('Content-Type', 'application/json');
  const response = await app.request(`${origin}${path}`, { method: options.method ?? 'POST', headers,
    body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)) }, bindings, ctx);
  return { response, ctx };
}
const stored = (id: string) => env.DB.prepare('SELECT * FROM items WHERE id=?').bind(id).first<Record<string, unknown>>();

describe('ingestion authentication, D1 uniqueness and background retrieval', () => {
  beforeEach(() => { jobs.send.mockClear(); jobs.sendBatch.mockClear(); vi.spyOn(globalThis, 'fetch').mockImplementation(async () => page()); });
  afterEach(() => { vi.restoreAllMocks(); });
  it('returns after saving and only enqueues a fetch in waitUntil', async () => {
    const { response, ctx } = await request('/api/ingest', { bearer: await bearer('ios'), body: { text: '共有した記事 https://EXAMPLE.com/page?utm_source=ios#body です' } });
    expect(response.status).toBe(201);
    const saved = await response.json() as Saved;
    expect(saved).toMatchObject({ ok: true, duplicate: false, canonical_url: 'https://example.com/page' });
    await waitOnExecutionContext(ctx);
    expect(jobs.send).toHaveBeenCalledWith({ type: 'fetch', itemId: saved.id });
    expect(fetch).not.toHaveBeenCalled();
    expect(await stored(saved.id)).toMatchObject({ source: 'share', status: 'pending', fetch_status: 'pending', fetch_attempts: 0, content_text: null });
  });
  it('deduplicates concurrent normalized URLs atomically, queues only one fetch, preserves the original source', async () => {
    const token = await bearer('extension');
    const requests = await Promise.all(Array.from({ length: 20 }, (_, i) => request('/api/ingest', {
      bearer: token, body: { url: `https://example.com/page?utm_source=${i}#${i}` },
    })));
    await Promise.all(requests.map(({ ctx }) => waitOnExecutionContext(ctx)));
    expect(requests.filter(({ response }) => response.status === 201)).toHaveLength(1);
    expect(requests.filter(({ response }) => response.status === 200)).toHaveLength(19);
    const bodies = await Promise.all(requests.map(({ response }) => response.json() as Promise<Saved>));
    expect(new Set(bodies.map(body => body.id)).size).toBe(1); expect(bodies.filter(body => body.duplicate)).toHaveLength(19);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM items').first()).toEqual({ count: 1 }); expect(fetch).not.toHaveBeenCalled(); expect(jobs.send).toHaveBeenCalledTimes(1);
    const id = bodies[0].id;
    expect(await stored(id)).toMatchObject({ source: 'extension', fetch_attempts: 0 });
    const repeat = await request('/api/items', { cookie: await session(), origin, body: { url: 'https://example.com/page' } });
    expect(repeat.response.status).toBe(200); await waitOnExecutionContext(repeat.ctx);
    expect(await stored(id)).toMatchObject({ source: 'extension', fetch_attempts: 0 });
  });
  it('accepts an extension Origin with Bearer, returns duplicates, and still rejects missing/wrong-purpose tokens', async () => {
    const extensionOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const token = await bearer('extension'), mcp = await bearer('mcp');
    const body = { url: 'https://example.com/from-extension' };
    const first = await request('/api/ingest', { origin: extensionOrigin, bearer: token, body });
    expect(first.response.status).toBe(201);
    const saved = await first.response.json() as Saved;
    await waitOnExecutionContext(first.ctx);
    const repeat = await request('/api/ingest', { origin: extensionOrigin, bearer: token, body });
    expect(repeat.response.status).toBe(200);
    expect(await repeat.response.json()).toMatchObject({ id: saved.id, duplicate: true });
    await waitOnExecutionContext(repeat.ctx);
    expect(first.response.headers.has('Access-Control-Allow-Origin')).toBe(false);
    // The host-permitted service worker does not need CORS. Do not enable arbitrary web origins.
    for (const [credential, expected] of [[undefined, 401], [randomToken(), 401], [mcp, 403]] as const) {
      const result = await request('/api/ingest', { origin: extensionOrigin, bearer: credential, body });
      expect(result.response.status).toBe(expected);
      expect(await result.response.json()).toMatchObject({ error: expected === 401 ? 'unauthorized' : 'token_scope_forbidden' });
      await waitOnExecutionContext(result.ctx);
    }
    expect(jobs.send).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('preserves a successful save and pending backlog when queue sending fails', async () => {
    jobs.send.mockRejectedValueOnce(new Error('queue unavailable'));
    const { response, ctx } = await request('/api/ingest', { bearer: await bearer('ios'), body: { url: 'https://example.com/lost-send' } });
    const saved = await response.json() as Saved; await waitOnExecutionContext(ctx);
    expect(response.status).toBe(201); expect(fetch).not.toHaveBeenCalled();
    expect(await stored(saved.id)).toMatchObject({ fetch_status: 'pending', fetch_attempts: 0, job_enqueued_at: null });
  });
  it('shares saving logic with the browser endpoint and protects detail reads', async () => {
    const cookie = await session();
    const { response, ctx } = await request('/api/items', { cookie, origin, body: { url: 'https://example.com' } });
    expect(response.status).toBe(201); const saved = await response.json() as Saved; await waitOnExecutionContext(ctx);
    expect(await stored(saved.id)).toMatchObject({ source: 'web' });
    const detail = await request(`/api/items/${saved.id}`, { method: 'GET', cookie });
    expect(detail.response.status).toBe(200);
    expect(await detail.response.json()).toMatchObject({ id: saved.id, image_urls: [], thread_post_ids: [], quoted_content: [], thread_partial: false });
    expect((await request(`/api/items/${saved.id}`, { method: 'GET' })).response.status).toBe(401);
    expect((await request('/api/items/missing', { method: 'GET', cookie })).response.status).toBe(404);
  });
  it('enforces token purposes, cookie/bearer separation, Origin and allowed methods', async () => {
    const cookie = await session(), ios = await bearer('ios'), mcp = await bearer('mcp');
    const body = { url: 'https://example.com' };
    for (const [path, options, expected] of [
      ['/api/ingest', { body }, 401], ['/api/ingest', { cookie, body }, 401],
      ['/api/ingest', { bearer: mcp, body }, 403], ['/api/ingest', { bearer: ios, method: 'GET' }, 405],
      ['/api/items', { bearer: ios, origin, body }, 401], ['/api/items', { cookie, body }, 403],
      ['/api/items', { cookie, origin: 'https://evil.example', body }, 403],
    ] as const) expect((await request(path, options)).response.status).toBe(expected);
    expect(fetch).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM items').first()).toEqual({ count: 0 });
  });
  it('rejects invalid input, malformed JSON, credentials and oversized request bodies before fetching', async () => {
    const token = await bearer('ios');
    for (const body of [null, [], {}, { url: 123 }, { text: 'no URL' }, { url: 'file:///x' }, { url: 'https://user:password@example.com' }]) {
      const result = await request('/api/ingest', { bearer: token, body });
      expect(result.response.status).toBe(400);
    }
    expect((await request('/api/ingest', { bearer: token, raw: '{' })).response.status).toBe(400);
    expect((await request('/api/ingest', { bearer: token, body: { text: 'x'.repeat(65000 + 1000) } })).response.status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('stores non-post X URLs without fetching and excludes them from retries', async () => {
    const token = await bearer('ios');
    for (const url of ['https://x.com/profile', 'https://twitter.com/i/article/123']) {
      const { response, ctx } = await request('/api/ingest', { bearer: token, body: { url: `${url}?s=20#top` } });
      const saved = await response.json() as Saved; await waitOnExecutionContext(ctx);
      expect(response.status).toBe(201); expect(saved.canonical_url).toBe(url);
      await fetchItemContent(env.DB, saved.id);
      expect(await stored(saved.id)).toMatchObject({ kind: 'web', fetch_status: 'failed',
        fetch_error: 'unsupported_x_url', fetch_attempts: 0, content_text: null });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('stops reclaiming CPU-interrupted jobs after three attempts and preserves active claims', async () => {
    const id = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,fetch_status,fetch_attempts,fetch_attempted_at)
      VALUES(?,?,?,'web','web',?,'fetching',?,?)`)
      .bind(id, 'https://example.com/cpu', 'https://example.com/cpu', Date.now(), MAX_FETCH_ATTEMPTS - 1, Date.now() - 120_000).run();
    const fetcher = vi.fn<Fetcher>().mockImplementation(async () => page());
    await fetchItemContent(env.DB, id, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Simulate termination after the claim was persisted, before a catch/finally.
    await env.DB.prepare("UPDATE items SET fetch_status='fetching',fetch_attempted_at=? WHERE id=?").bind(Date.now(), id).run();
    await fetchItemContent(env.DB, id, fetcher);
    expect(await stored(id)).toMatchObject({ fetch_status: 'fetching', fetch_attempts: MAX_FETCH_ATTEMPTS });
    await env.DB.prepare('UPDATE items SET fetch_attempted_at=? WHERE id=?').bind(Date.now() - 120_000, id).run();
    await Promise.all([fetchItemContent(env.DB, id, fetcher), fetchItemContent(env.DB, id, fetcher)]);
    await fetchItemContent(env.DB, id, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await stored(id)).toMatchObject({ fetch_status: 'failed', fetch_error: 'fetch_attempts_exhausted', fetch_attempts: MAX_FETCH_ATTEMPTS });
  });
  it('keeps URLs after fetch failures, records controlled reasons, and exposes a reusable retry function', async () => {
    const token = await bearer('ios');
    vi.mocked(fetch).mockRejectedValue(new Error('private provider error body'));
    const { response, ctx } = await request('/api/ingest', { bearer: token, body: { url: 'https://example.com/fail' } });
    const { id } = await response.json() as Saved; await waitOnExecutionContext(ctx); await fetchItemContent(env.DB, id);
    expect(response.status).toBe(201);
    expect(await stored(id)).toMatchObject({ canonical_url: 'https://example.com/fail', fetch_status: 'failed', fetch_error: 'fetch_failed', fetch_attempts: 1, status: 'pending' });
    await fetchItemContent(env.DB, id, vi.fn<Fetcher>().mockImplementation(async () => page()));
    expect(await stored(id)).toMatchObject({ fetch_status: 'done', fetch_error: null, fetch_attempts: 2 });
  });
  it('retains non-HTML filenames and does not pretend that PDF text was fetched', async () => {
    vi.mocked(fetch).mockImplementation(async () => new Response('pdf', { headers: { 'Content-Type': 'application/pdf' } }));
    const { response, ctx } = await request('/api/ingest', { bearer: await bearer('ios'), body: { url: 'https://example.com/book.pdf' } });
    const saved = await response.json() as Saved; await waitOnExecutionContext(ctx); await fetchItemContent(env.DB, saved.id);
    expect(await stored(saved.id)).toMatchObject({ source_title: 'book.pdf', fetch_status: 'failed', fetch_error: 'non_html', content_text: null, fetched_at: null });
  });
  it('preserves meaningful punctuation in dedicated URL values and records timeout failures', async () => {
    vi.mocked(fetch).mockRejectedValue(new DOMException('deadline', 'TimeoutError'));
    const { response, ctx } = await request('/api/ingest', { bearer: await bearer('ios'), body: { url: 'https://example.com/?q=hello!&ending=.' } });
    const saved = await response.json() as Saved; await waitOnExecutionContext(ctx);
    expect(saved.canonical_url).toBe('https://example.com/?q=hello!&ending=.'); await fetchItemContent(env.DB, saved.id);
    expect(await stored(saved.id)).toMatchObject({ fetch_status: 'failed', fetch_error: 'timeout' });
  });
  it('deduplicates X aliases by ID and persists content, dates and ordered IDs from mocked providers', async () => {
    vi.mocked(fetch).mockImplementation(async url => Response.json(String(url).includes('/thread/') ? { ...long, thread: [long.status] } : long));
    const token = await bearer('ios');
    const first = await request('/api/ingest', { bearer: token, body: { url: `https://twitter.com/oldname/status/${long.status.id}?s=20` } });
    const saved = await first.response.json() as Saved; await waitOnExecutionContext(first.ctx); await fetchItemContent(env.DB, saved.id);
    const second = await request('/api/ingest', { bearer: token, body: { url: `https://fixupx.com/newname/status/${long.status.id}/photo/1` } });
    expect(second.response.status).toBe(200); expect(await second.response.json()).toMatchObject({ id: saved.id, duplicate: true });
    expect(await stored(saved.id)).toMatchObject({ kind: 'x', fetch_status: 'done', content_text: long.status.text,
      author: 'Sam Altman (@sama)', published_at: long.status.created_timestamp * 1000, thread_post_ids: JSON.stringify([long.status.id]) });
  });
  it('claims retries atomically and reclaims interrupted fetching states', async () => {
    const token = await bearer('ios');
    const { response, ctx } = await request('/api/ingest', { bearer: token, body: { url: 'https://example.com/retry' } });
    const saved = await response.json() as Saved; await waitOnExecutionContext(ctx);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn<Fetcher>().mockImplementation(async () => { await barrier; return page(); });
    const a = fetchItemContent(env.DB, saved.id, fetcher), b = fetchItemContent(env.DB, saved.id, fetcher);
    release(); await Promise.all([a, b]); expect(fetcher).toHaveBeenCalledTimes(1);
    await env.DB.prepare("UPDATE items SET fetch_status='fetching',fetch_attempted_at=? WHERE id=?")
      .bind(Date.now() - 120_000, saved.id).run();
    await fetchItemContent(env.DB, saved.id, fetcher);
    expect(await stored(saved.id)).toMatchObject({ fetch_status: 'done', fetch_attempts: 2 });
  });
});
