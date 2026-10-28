import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockQueue } from './queue-mock';
import { app } from '../src/server';
import { decrypt, randomToken, sha256 } from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME } from '../src/server/auth/session';
import type { Bindings } from '../src/server/types';
import { getSettings, reserveUsage, usageStatus } from '../src/server/ai/store';
import { BUILTIN_PRICES, DEFAULT_MODELS, estimatedCost } from '../src/server/ai/model';
import { AI_TEST_TIMEOUT_MS, estimateInputTokens } from '../src/server/ai/gateway';
import { dedupeKey } from '../src/shared/url';

const jobs = mockQueue();
const origin = 'http://localhost:5173', secret = btoa('b'.repeat(32));
const bindings: Bindings = { ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: origin, SETUP_SECRET: '', ENCRYPTION_KEY: secret,
  CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway', CF_AIG_TOKEN: 'test-token' };
async function session() {
  const token = randomToken(), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME).run();
  return `${SESSION_COOKIE}=${token}`;
}
let cookie = '';
async function request(path = '', method = 'GET', body?: unknown, auth = true, requestOrigin: string | null = origin) {
  const ctx = createExecutionContext(), headers = new Headers({ 'Content-Type': 'application/json' });
  if (auth) headers.set('Cookie', cookie);
  if (requestOrigin) headers.set('Origin', requestOrigin);
  const result = await app.request(`${origin}${path.startsWith('/api/') ? path : `/api/settings/ai${path}`}`, { method, headers,
    body: body === undefined ? undefined : JSON.stringify(body) }, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return result;
}
const config = { ai_provider: 'openai', ai_model: 'gpt-6-luna', daily_limit: 100, cost_limit_1h: 0.5, cost_limit_24h: 2 };
async function configured() {
  expect((await request('', 'PUT', config)).status).toBe(200);
  expect((await request('/key', 'PUT', { key: 'test-api-key-1234' })).status).toBe(200);
}
async function item(id: string, source = 'web') {
  const url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,retry_count,created_at,dedupe_key)
    VALUES(?,?,?,'web',?,'ページの本文です。','done','failed',3,0,?)`).bind(id, url, url, source, dedupeKey(url)).run();
}
describe('session-only AI settings and resummary API', () => {
  beforeEach(async () => { jobs.send.mockClear(); jobs.sendBatch.mockClear(); cookie = await session(); vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External requests disabled')); });
  afterEach(() => vi.restoreAllMocks());
  it('counts items with a failed summary or content fetch in usage status', async () => {
    await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,fetch_status) VALUES
      ('ai-fail','https://example.com/ai-fail','https://example.com/ai-fail','web','web',1,'failed','done'),
      ('fetch-fail','https://example.com/fetch-fail','https://example.com/fetch-fail','web','web',2,'pending','failed'),
      ('both-fail','https://example.com/both-fail','https://example.com/both-fail','web','web',3,'failed','failed'),
      ('ok','https://example.com/ok','https://example.com/ok','web','web',4,'done','done')`).run();
    expect((await usageStatus(env.DB)).failed_items).toBe(3);
  });
  it('stores independent primary and fallback settings, encrypted keys and last4 without exposing either secret', async () => {
    await configured();
    expect((await request('', 'PUT', { ai_fallback_provider: 'engy', ai_fallback_model: DEFAULT_MODELS.engy })).status).toBe(200);
    expect((await request('/key?slot=fallback', 'PUT', { key: 'engy-fixture-key-5678' })).status).toBe(200);
    const row = (await getSettings(env.DB))!;
    expect(await decrypt(row.ai_fallback_api_key_encrypted!, secret)).toBe('engy-fixture-key-5678');
    expect(await decrypt(row.ai_api_key_encrypted!, secret)).toBe('test-api-key-1234');
    const response = await request(), text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ ai_provider: 'openai', ai_api_key_last4: '1234', ai_fallback_provider: 'engy', ai_fallback_api_key_last4: '5678' });
    for (const privateValue of [row.ai_api_key_encrypted!, row.ai_fallback_api_key_encrypted!, 'engy-fixture-key', 'test-api-key', 'encrypted']) expect(text).not.toContain(privateValue);
    await request('/key?slot=fallback', 'PUT', { key: 'engy-fixture-key-5678' });
    expect((await getSettings(env.DB))?.ai_fallback_api_key_encrypted).not.toBe(row.ai_fallback_api_key_encrypted);
    await request('/key?slot=fallback', 'DELETE');
    expect(await getSettings(env.DB)).toMatchObject({ ai_fallback_api_key_encrypted: null, ai_fallback_api_key_last4: null, ai_api_key_last4: '1234' });
    await request('/key?slot=fallback', 'PUT', { key: 'engy-fixture-key-5678' });
    await request('', 'PUT', { ai_fallback_provider: 'deepseek', ai_fallback_model: DEFAULT_MODELS.deepseek });
    expect((await getSettings(env.DB))?.ai_fallback_api_key_encrypted).toBeNull();
    await request('/key?slot=fallback', 'PUT', { key: 'fallback-test-key' });
    await request('', 'PUT', { ai_fallback_provider: null });
    expect(await getSettings(env.DB)).toMatchObject({ ai_fallback_provider: null, ai_fallback_api_key_encrypted: null, ai_api_key_last4: '1234' });
    expect((await request('/key?slot=fallback', 'PUT', { key: 'fallback-test-key' })).status).toBe(409);
    expect((await request('/test?slot=fallback', 'POST')).status).toBe(409);
  });
  it('allows engy as primary and stores its custom model prices', async () => {
    await configured();
    expect((await request('', 'PUT', { ai_provider: 'engy', ai_model: DEFAULT_MODELS.engy })).status).toBe(200);
    expect((await request('/prices', 'PUT', { provider: 'engy', model: 'custom-engy-model', input_per_mtok: 0.03, cached_input_per_mtok: 0.006, cache_write_per_mtok: 0.03, output_per_mtok: 0.12 })).status).toBe(200);
    expect(await (await request()).json()).toMatchObject({ ai_provider: 'engy', price_overrides: [{ provider: 'engy', model: 'custom-engy-model' }] });
  });
  it('tests Google for zero cost with zero dollar caps while retaining quotas and paid override validation', async () => {
    await request('', 'PUT', { ...config, ai_provider: 'google', ai_model: DEFAULT_MODELS.google, cost_limit_1h: 0, cost_limit_24h: 0 });
    await request('/key', 'PUT', { key: 'test-google-fixture-key' });
    vi.mocked(fetch).mockImplementation(async () => Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    for (let n = 0; n < 3; n++) expect((await request('/test', 'POST')).status).toBe(200);
    expect((await request('/test', 'POST')).status).toBe(409); expect(fetch).toHaveBeenCalledTimes(3);
    expect(await usageStatus(env.DB)).toMatchObject({ hour: { calls: 3, input_tokens: 60, output_tokens: 15, estimated_cost: 0 } });
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ reasoning_effort: 'minimal' });
    expect(JSON.parse(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).get('cf-aig-custom-cost')!))
      .toEqual({ per_token_in: 0, per_token_out: 0, per_cache_read_token: 0, per_cache_write_token: 0 });
    const price = { provider: 'google', model: DEFAULT_MODELS.google, input_per_mtok: 0.3, cached_input_per_mtok: 0.03, cache_write_per_mtok: 0.3, output_per_mtok: 2.5 };
    expect((await request('/prices', 'PUT', { ...price, input_per_mtok: 0, cached_input_per_mtok: 0 })).status).toBe(400);
    expect((await request('/prices', 'PUT', { ...price, accounting: 'google_free_tier' })).status).toBe(400);
    expect((await request('/prices', 'PUT', price)).status).toBe(200);
    expect(await (await request()).json()).toMatchObject({ price_overrides: [price] });
  });
  it.each([{ ai_fallback_provider: 'invalid' }, { ai_fallback_model: '' }, { ai_fallback_model: null }])('validates fallback settings %#', async body => {
    await configured(); expect((await request('', 'PUT', body)).status).toBe(400);
  });
  it('authenticates both slot endpoints and rejects arbitrary slot names', async () => {
    for (const [path, method, body] of [['/key?slot=fallback', 'PUT', { key: 'fixture-key' }], ['/key?slot=fallback', 'DELETE', undefined], ['/test?slot=fallback', 'POST', undefined]] as const) {
      expect((await request(path, method, body, false)).status).toBe(401);
      expect((await request(path, method, body, true, 'https://evil.example')).status).toBe(403);
      expect((await request(path.replace('fallback', 'invalid'), method, body)).status).toBe(400);
    }
  });
  it('tests each saved slot independently with a single shared connection-test quota', async () => {
    await configured(); await request('/key?slot=fallback', 'PUT', { key: 'engy-fixture-key' });
    vi.mocked(fetch).mockImplementation(async () => Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    expect((await request('/test?slot=primary', 'POST')).status).toBe(200);
    expect((await request('/test?slot=fallback', 'POST')).status).toBe(200);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('/openai/chat/completions');
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain('/custom-engy/v1/chat/completions');
    expect(new Headers(vi.mocked(fetch).mock.calls[1][1]?.headers).get('Authorization')).toBe('Bearer engy-fixture-key');
    expect((await request('/test?slot=fallback', 'POST')).status).toBe(200);
    expect((await request('/test?slot=primary', 'POST')).status).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(await usageStatus(env.DB)).toMatchObject({ hour: { calls: 3, fallback_operations: 0 } });
    expect((await env.DB.prepare('SELECT service_slot FROM ai_usage ORDER BY rowid').all()).results).toEqual([{ service_slot: 'primary' }, { service_slot: 'fallback' }, { service_slot: 'fallback' }]);
  });
  it('does not automatically fall back when an individual primary connection test gets 429', async () => {
    await configured(); await request('/key?slot=fallback', 'PUT', { key: 'engy-fixture-key' });
    vi.mocked(fetch).mockImplementation(async () => new Response('', { status: 429 }));
    expect((await request('/test?slot=primary', 'POST')).status).toBe(502);
    expect(fetch).toHaveBeenCalledOnce(); expect((await getSettings(env.DB))?.ai_429_streak).toBe(1);
  });
  it('clears primary cooldown on a provider/model or primary key change and retains it on budget changes', async () => {
    await configured(); await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=9999999999999').run();
    await request('', 'PUT', { daily_limit: 20 }); expect((await getSettings(env.DB))?.ai_primary_cooldown_until).toBe(9999999999999);
    await request('', 'PUT', { ai_model: 'another-model' }); expect((await getSettings(env.DB))?.ai_primary_cooldown_until).toBe(0);
    await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=9999999999999').run();
    await request('/key?slot=primary', 'PUT', { key: 'updated-primary-key' }); expect((await getSettings(env.DB))?.ai_primary_cooldown_until).toBe(0);
  });
  it('requires a session on every AI endpoint and exact Origin on mutations', async () => {
    for (const [path, method, body] of [['', 'GET', undefined], ['/usage', 'GET', undefined], ['', 'PUT', config],
      ['/key', 'PUT', { key: 'test-123456' }], ['/key', 'DELETE', undefined], ['/test', 'POST', undefined], ['/resume', 'POST', undefined],
      ['/prices', 'PUT', {}], ['/api/items/missing/resummarize', 'POST', undefined]] as const) {
      expect((await request(path, method, body, false)).status).toBe(401);
      if (method !== 'GET') expect((await request(path, method, body, true, 'https://evil.example')).status).toBe(403);
    }
    expect((await request('', 'PUT', config, true, null)).status).toBe(403);
  });
  it('encrypts keys with random IVs, returns only last4 and supports deletion/provider change', async () => {
    await configured();
    const row = (await getSettings(env.DB))!;
    expect(row.ai_api_key_encrypted).toMatch(/^v1\./); expect(row.ai_api_key_encrypted).not.toContain('test-api-key');
    expect(await decrypt(row.ai_api_key_encrypted!, secret)).toBe('test-api-key-1234');
    const result = await request(); const text = await result.text(); expect(text).toContain('1234');
    expect(text).not.toContain('test-api-key'); expect(text).not.toContain(row.ai_api_key_encrypted!); expect(text).not.toContain('encrypted');
    await request('/key', 'PUT', { key: 'test-api-key-1234' }); expect((await getSettings(env.DB))?.ai_api_key_encrypted).not.toBe(row.ai_api_key_encrypted);
    await request('', 'PUT', { ai_provider: 'google', ai_model: 'gemini-2.5-flash-lite' });
    expect((await getSettings(env.DB))?.ai_api_key_last4).toBeNull();
    await request('/key', 'PUT', { key: 'test-google-key' }); await request('/key', 'DELETE');
    expect((await getSettings(env.DB))?.ai_api_key_encrypted).toBeNull();
  });
  it.each([{ ai_provider: 'other' }, { ai_model: 'invalid model' }, { daily_limit: -1 }, { daily_limit: 1.5 },
    { cost_limit_1h: -0.1 }, { ai_paused: false }, { unknown: true }])('rejects invalid settings %#', async body => {
    expect((await request('', 'PUT', body)).status).toBe(400);
  });
  it('adds and overrides prices, including cached input, without accepting negative values', async () => {
    await configured();
    const price = { provider: 'openai', model: 'custom', input_per_mtok: 1, cached_input_per_mtok: 0.1, cache_write_per_mtok: 1.25, output_per_mtok: 2 };
    expect((await request('/prices', 'PUT', price)).status).toBe(200);
    expect((await request('/prices', 'PUT', { ...price, output_per_mtok: -1 })).status).toBe(400);
    expect(await (await request()).json()).toMatchObject({ price_overrides: [price] });
  });
  it('rejects zero/tiny prices in the API and D1, including overrides of built-in prices', async () => {
    await configured();
    const price = { provider: 'openai', model: 'gpt-6-luna', ...BUILTIN_PRICES.openai['gpt-6-luna'] };
    for (const key of ['input_per_mtok', 'cache_write_per_mtok', 'output_per_mtok'] as const) {
      for (const n of [0, 0.000999, -1, 1_000_001]) {
        const invalid = { ...price, [key]: n };
        expect((await request('/prices', 'PUT', invalid)).status).toBe(400);
        await expect(env.DB.prepare(`INSERT INTO ai_model_prices VALUES(?,?,?,?,?,?)`)
          .bind(invalid.provider, invalid.model, invalid.input_per_mtok, invalid.cached_input_per_mtok,
            invalid.cache_write_per_mtok, invalid.output_per_mtok).run()).rejects.toThrow();
      }
    }
    expect((await request('/prices', 'PUT', { ...price, cached_input_per_mtok: 0.11 })).status).toBe(400);
    await expect(env.DB.prepare(`INSERT INTO ai_model_prices VALUES('openai','custom',0.1,0.11,0.125,0.5)`).run()).rejects.toThrow();
    expect((await request('/prices', 'PUT', { ...price, input_per_mtok: 0.001, cached_input_per_mtok: 0,
      cache_write_per_mtok: 0.001, output_per_mtok: 0.001 })).status).toBe(200);
  });
  it('reserves write-priced input, passes Gateway write costs and settles cache writes', async () => {
    await configured();
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const input = estimateInputTokens(JSON.parse(String(init?.body)));
      expect((await usageStatus(env.DB)).hour).toMatchObject({ reservations: 1,
        estimated_cost: estimatedCost(input, 64, BUILTIN_PRICES.openai['gpt-6-luna']) });
      expect(JSON.parse(new Headers(init?.headers).get('cf-aig-custom-cost')!)).toMatchObject({ per_cache_write_token: 0.125 / 1e6 });
      return Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cache_write_tokens: 1000 } } });
    });
    expect((await request('/test', 'POST')).status).toBe(200);
    expect((await usageStatus(env.DB)).hour).toMatchObject({ estimated_cost: 0.00013, cache_write_tokens: 1000 });
  });
  it.each(['cost_limit_1h', 'cost_limit_24h', 'daily_limit'])('does not call connection tests when %s is zero', async name => {
    await configured(); await request('', 'PUT', { [name]: 0 });
    expect((await request('/test', 'POST')).status).toBe(409);
    expect(fetch).not.toHaveBeenCalled();
    expect((await usageStatus(env.DB)).hour).toMatchObject({ calls: 0 });
  });
  it.each(['cost_limit', 'gateway_429'])('does not call connection tests while paused for %s', async reason => {
    await configured(); await env.DB.prepare('UPDATE settings SET ai_paused=1,ai_pause_reason=?').bind(reason).run();
    expect((await request('/test', 'POST')).status).toBe(409); expect(fetch).not.toHaveBeenCalled();
  });
  it('atomically limits concurrent connection tests from multiple tabs to three per minute', async () => {
    await configured();
    vi.mocked(fetch).mockImplementation(async () => Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    const results = await Promise.all(Array.from({ length: 12 }, () => request('/test', 'POST')));
    expect(results.filter(r => r.status === 200)).toHaveLength(3);
    expect(results.filter(r => r.status === 409)).toHaveLength(9);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect((await usageStatus(env.DB)).hour).toMatchObject({ calls: 3 });
    expect((await getSettings(env.DB))?.ai_paused).toBe(0);
  });
  it('treats five concurrent resummaries and requests during retry delay as existing work', async () => {
    await configured(); await item('repeat');
    const results = await Promise.all(Array.from({ length: 5 }, () => request('/api/items/repeat/resummarize', 'POST')));
    expect(results.every(r => r.status === 202)).toBe(true); expect(jobs.send).toHaveBeenCalledOnce();
    const stamp = await env.DB.prepare(`SELECT job_enqueued_at FROM items WHERE id='repeat'`).first();
    await env.DB.prepare(`UPDATE items SET status='failed',retry_count=1 WHERE id='repeat'`).run();
    for (let i = 0; i < 5; i++) expect((await request('/api/items/repeat/resummarize', 'POST')).status).toBe(202);
    expect(jobs.send).toHaveBeenCalledOnce();
    expect(await env.DB.prepare(`SELECT status,retry_count,job_enqueued_at FROM items WHERE id='repeat'`).first())
      .toEqual({ status: 'failed', retry_count: 1, ...stamp });
    await env.DB.prepare(`UPDATE items SET job_enqueued_at=NULL WHERE id='repeat'`).run();
    expect((await request('/api/items/repeat/resummarize', 'POST')).status).toBe(202);
    expect(jobs.send).toHaveBeenCalledOnce();
    expect(await env.DB.prepare(`SELECT retry_count,job_enqueued_at FROM items WHERE id='repeat'`).first())
      .toEqual({ retry_count: 1, job_enqueued_at: null });
  });
  it('makes a small mocked connection test and includes it in rolling costs, without counting as a daily item', async () => {
    await configured();
    vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    expect((await request('/test', 'POST')).status).toBe(200); expect(fetch).toHaveBeenCalledTimes(1);
    expect((await usageStatus(env.DB)).hour).toMatchObject({ calls: 1, estimated_cost: 0.0000045 });
    expect((await usageStatus(env.DB)).today).toBe(0);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ max_completion_tokens: 64 });
  });
  it('prevents connection tests while paused, resumes, and immediately rechecks unchanged budget limits', async () => {
    await configured(); await env.DB.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason='cost_limit',cost_limit_1h=0`).run();
    expect((await request('/test', 'POST')).status).toBe(409); expect(fetch).not.toHaveBeenCalled();
    expect(await (await request('/resume', 'POST')).json()).toMatchObject({ ok: true, ai_paused: false });
    expect((await request('/test', 'POST')).status).toBe(409); expect((await getSettings(env.DB))?.ai_paused).toBe(1);
  });
  it.each([false, true])('pauses anomalous connection-test usage and keeps its reservation until explicit resume (unknown=%s)', async unknown => {
    await configured();
    vi.mocked(fetch).mockImplementation(async () => Response.json({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: unknown ? 100 : 20000, completion_tokens: 5,
        ...(unknown ? { prompt_tokens_details: { new_tokens: 4000 } } : {}) },
    }));
    const response = await request('/test', 'POST');
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ ok: false, error: 'usage_unrecognized', reason: 'usage_unrecognized',
      http_status: 200, duration_ms: expect.any(Number), unknown_usage_paths: unknown ? ['usage.prompt_tokens_details.new_tokens'] : [] });
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    const cost = estimatedCost(estimateInputTokens(body), 64, BUILTIN_PRICES.openai['gpt-6-luna']);
    expect(await env.DB.prepare('SELECT estimated_cost,state,error FROM ai_usage').first())
      .toEqual({ estimated_cost: cost, state: 'uncertain', error: 'usage_unrecognized' });
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect((await request('/test', 'POST')).status).toBe(409);
    expect(fetch).toHaveBeenCalledOnce();
    expect(await (await request('/resume', 'POST')).json()).toMatchObject({ ai_paused: false, pause_reason: null });
    expect(await env.DB.prepare('SELECT estimated_cost FROM ai_usage').first()).toEqual({ estimated_cost: cost });
  });
  it('requeues deferred work on resume without directly calling AI', async () => {
    await configured(); await item('waiting');
    await env.DB.prepare(`UPDATE items SET retry_count=0,status='pending' WHERE id='waiting'`).run();
    await env.DB.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason='gateway_429',ai_429_streak=2`).run();
    expect((await request('/resume', 'POST')).status).toBe(200);
    expect(jobs.sendBatch).toHaveBeenCalledWith([{ body: { type: 'ai', itemId: 'waiting' } }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 0, ai_pause_reason: null, ai_429_streak: 0 });
  });
  it('returns and logs only safe connection-test diagnostics on success', async () => {
    await configured();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: '{"ok":true,"private":"body-canary"}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    const response = await request('/test', 'POST'), data = await response.json<{ duration_ms: number }>();
    expect(data).toMatchObject({ ok: true, reason: 'ok', http_status: 200, duration_ms: expect.any(Number), unknown_usage_paths: [] });
    expect(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).get('cf-aig-request-timeout')).toBe(String(AI_TEST_TIMEOUT_MS));
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({ service: 'openai', model: 'gpt-6-luna', http_status: 200, duration_ms: data.duration_ms, reason: 'ok' });
    for (const privateText of ['body-canary', 'test-api-key', 'test-token', 'content', 'messages']) {
      expect(JSON.stringify(data)).not.toContain(privateText); expect(JSON.stringify(log.mock.calls)).not.toContain(privateText);
    }
  });
  it.each([401, 429, 503])('returns provider HTTP %s while keeping upstream error bodies private', async status => {
    await configured(); const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValue(new Response('private-error-body', { status }));
    const response = await request('/test', 'POST'), data = await response.json();
    expect(response.status).toBe(502);
    expect(data).toMatchObject({ ok: false, reason: status === 429 ? 'gateway_429' : `ai_http_${status}`, http_status: status, duration_ms: expect.any(Number) });
    expect(log).toHaveBeenCalledOnce(); expect(JSON.stringify([data, log.mock.calls])).not.toContain('private-error-body');
  });
  it('records bounded engy unknown paths, latches the pause and allows explicit resume without refunding', async () => {
    await configured(); await request('/key?slot=fallback', 'PUT', { key: 'engy-fixture-key' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: 'private-output' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1289, completion_tokens: 64, cost: 'private-cost-value', total_cost: 77,
        prompt_tokens_details: { cached_tokens: 1, audio_tokens: 'private-audio-value' } } }));
    const response = await request('/test?slot=fallback', 'POST'), data = await response.json();
    const paths = ['usage.cost', 'usage.total_cost', 'usage.prompt_tokens_details.audio_tokens'];
    expect(data).toMatchObject({ ok: false, reason: 'usage_unrecognized', http_status: 200, unknown_usage_paths: paths });
    const row = await env.DB.prepare('SELECT estimated_cost,state,error,unknown_usage_paths FROM ai_usage').first();
    expect(row).toMatchObject({ state: 'uncertain', error: 'usage_unrecognized', unknown_usage_paths: JSON.stringify(paths) });
    expect(await (await request('/usage')).json()).toMatchObject({ ai_paused: true, pause_reason: 'usage_unrecognized', unknown_usage_paths: paths });
    expect(log).toHaveBeenCalledOnce();
    for (const privateText of ['private-output', 'private-cost-value', 'private-audio-value', 'engy-fixture-key']) {
      expect(JSON.stringify([data, row, log.mock.calls])).not.toContain(privateText);
    }
    await request('/test?slot=fallback', 'POST'); expect(fetch).toHaveBeenCalledOnce();
    await request('/resume', 'POST');
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 0, ai_pause_reason: null });
    expect((await env.DB.prepare('SELECT estimated_cost FROM ai_usage').first())?.estimated_cost).toBe(row?.estimated_cost);
    vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    expect((await request('/test?slot=fallback', 'POST')).status).toBe(200);
  });
  it('reports a network failure with no HTTP response and preserves the full reservation', async () => {
    await configured(); const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(fetch).mockRejectedValue(new Error('private-network-detail'));
    expect(await (await request('/test', 'POST')).json()).toMatchObject({ ok: false, reason: 'ai_network_error', http_status: null, duration_ms: expect.any(Number) });
    expect(await env.DB.prepare('SELECT state,error FROM ai_usage').first()).toEqual({ state: 'uncertain', error: 'ai_network_error' });
    expect(log).toHaveBeenCalledOnce(); expect(JSON.stringify(log.mock.calls)).not.toContain('private-network-detail');
  });
  it('reports a body timeout with the received HTTP status and retains the reserved cost', async () => {
    await configured(); const timeout = AbortSignal.timeout.bind(AbortSignal);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(10));
    const cancel = vi.fn();
    vi.mocked(fetch).mockResolvedValue(new Response(new ReadableStream({ cancel })));
    const data = await (await request('/test', 'POST')).json();
    expect(data).toMatchObject({ ok: false, reason: 'ai_timeout', http_status: 200, duration_ms: expect.any(Number) });
    expect(cancel).toHaveBeenCalledOnce(); expect(fetch).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce(); expect(JSON.parse(log.mock.calls[0][0]).reason).toBe('ai_timeout');
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(await env.DB.prepare('SELECT state,estimated_cost FROM ai_usage').first()).toEqual({ state: 'uncertain',
      estimated_cost: estimatedCost(estimateInputTokens(body), 64, BUILTIN_PRICES.openai['gpt-6-luna']) });
  });
  it('reports invalid test output and admission failures without exposing model output', async () => {
    await configured(); const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: 'private-invalid-output' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    expect(await (await request('/test', 'POST')).json()).toMatchObject({ ok: false, reason: 'invalid_ai_output', http_status: 200 });
    expect(JSON.parse(log.mock.calls[0][0]).reason).toBe('invalid_ai_output');
    await env.DB.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason='usage_unrecognized'`).run();
    expect(await (await request('/test', 'POST')).json()).toMatchObject({ ok: false, reason: 'ai_admission_deferred', http_status: null });
    expect(fetch).toHaveBeenCalledOnce(); expect(log).toHaveBeenCalledOnce();
  });
  it('explicitly disables thinking for the DeepSeek connection test', async () => {
    await request('', 'PUT', { ...config, ai_provider: 'deepseek', ai_model: 'deepseek-flash' });
    await request('/key', 'PUT', { key: 'test-deepseek-key' });
    vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    expect((await request('/test', 'POST')).status).toBe(200);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({ thinking: { type: 'disabled' } });
  });
  it('resets retries for resummary while charging imported items normally and preserving an active claim', async () => {
    await configured(); await item('imported', 'karakeep'); await env.DB.prepare('UPDATE settings SET daily_limit=0').run();
    expect((await request('/api/items/imported/resummarize', 'POST')).status).toBe(202);
    expect(await env.DB.prepare(`SELECT status,retry_count,ai_runs FROM items WHERE id='imported'`).first()).toEqual({ status: 'pending', retry_count: 0, ai_runs: 1 });
    expect(fetch).not.toHaveBeenCalled(); expect(jobs.send).toHaveBeenCalledWith({ type: 'ai', itemId: 'imported' });
    await env.DB.prepare('UPDATE settings SET daily_limit=100').run(); const current = (await getSettings(env.DB))!;
    expect(await reserveUsage(env.DB, { id: 'active', itemId: 'imported', operationId: 'active', provider: 'openai', model: 'gpt-6-luna',
      input: 100, output: 100, cost: 0.001, version: current.ai_config_version, purpose: 'summary' })).toBe(true);
    expect((await request('/api/items/imported/resummarize', 'POST')).status).toBe(409);
    expect((await request('/api/items/missing/resummarize', 'POST')).status).toBe(404);
  });
});
