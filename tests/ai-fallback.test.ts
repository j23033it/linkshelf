import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { AI_LEASE_MS, processItem, PRIMARY_COOLDOWN_MS, recoverProcessing } from '../src/server/ai/process';
import { getSettings, MAX_AI_CALLS_PER_ITEM, MIGRATION_EXEMPT_BUDGET_USD, reserveUsage, settleUsage, usageStatus } from '../src/server/ai/store';
import { requestResummary } from '../src/server/ai/routes';
import { requeuePending } from '../src/server/jobs';
import * as store from '../src/server/ai/store';
import { BUILTIN_PRICES, DEFAULT_MODELS, estimatedCost, readUsage, type Provider } from '../src/server/ai/model';
import { estimateInputTokens, GATEWAY_ROUTES, requestBody } from '../src/server/ai/gateway';
import { dedupeKey } from '../src/shared/url';
import { mockQueue } from './queue-mock';

const secret = btoa('f'.repeat(32));
const bindings: Bindings = { ...env, JOBS: mockQueue(), RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173', SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'test-token', CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway' };
const summary = { title: '日本語の記事タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'], summary: '記事の要約です。', tags: ['技術'], list_ids: [] };
const completion = (content = JSON.stringify(summary), usage: unknown = { prompt_tokens: 100, completion_tokens: 20 }) =>
  Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage });
const http = (status: number) => new Response('private upstream error must not be saved', { status });
const rows = async () => (await env.DB.prepare('SELECT * FROM ai_usage ORDER BY rowid').all()).results;
async function item(source = 'web') {
  const id = crypto.randomUUID(), url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,created_at,dedupe_key)
    VALUES(?,?,?,'web',?,'記事の本文です。','done','pending',?,?)`).bind(id, url, url, source, Date.now(), dedupeKey(url)).run();
  return id;
}
async function configure(primary: Provider = 'google', fallback: Provider | null = 'engy') {
  await env.DB.prepare(`UPDATE settings SET ai_provider=?,ai_model=?,ai_api_key_encrypted=?,ai_fallback_provider=?,
    ai_fallback_model=?,ai_fallback_api_key_encrypted=?`).bind(primary, DEFAULT_MODELS[primary], await encrypt('primary-fixture-key', secret),
    fallback, fallback ? DEFAULT_MODELS[fallback] : null, fallback ? await encrypt('fallback-fixture-key', secret) : null).run();
}

describe('primary/fallback AI admission and bounded execution', () => {
  beforeEach(async () => { await configure(); vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Real AI calls forbidden')); });
  afterEach(() => vi.restoreAllMocks());
  it('reserves and settles both providers, retains failed primary cost and reports one fallback operation', async () => {
    const id = await item();
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(429)).mockImplementation(async (url, init) => {
      expect(String(url).endsWith('/custom-engy/v1/chat/completions')).toBe(true);
      const body = JSON.parse(String(init?.body)), headers = new Headers(init?.headers);
      expect(body).toMatchObject({ model: DEFAULT_MODELS.engy, chat_template_kwargs: { thinking: false }, response_format: { type: 'json_object' } });
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(headers.get('Authorization')).toBe('Bearer fallback-fixture-key');
      expect(headers.get('cf-aig-max-attempts')).toBe('1');
      expect(headers.get('cf-aig-no-wholesale')).toBe('true');
      expect(JSON.parse(headers.get('cf-aig-custom-cost')!)).toMatchObject({ per_token_in: 0.03 / 1e6, per_token_out: 0.12 / 1e6, per_cache_read_token: 0.006 / 1e6 });
      expect((await rows())[1]).toMatchObject({ state: 'reserved', estimated_cost: estimatedCost(estimateInputTokens(body), 1800, BUILTIN_PRICES.engy[DEFAULT_MODELS.engy]) });
      return completion(undefined, { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 60 } });
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledTimes(2);
    expect(await rows()).toMatchObject([{ service_slot: 'primary', provider: 'google', state: 'uncertain', error: 'gateway_429' },
      { service_slot: 'fallback', provider: 'engy', model: DEFAULT_MODELS.engy, state: 'settled', cached_input_tokens: 60 }]);
    expect((await rows())[0].estimated_cost).toBe(0); // Google free-tier accounting.
    expect(await getSettings(env.DB)).toMatchObject({ ai_429_streak: 0, ai_paused: 0 });
    expect(await usageStatus(env.DB)).toMatchObject({ today: 1, hour: { calls: 2, fallback_operations: 1 } });
  });
  it('does not repair or retry an invalid hook from DeepSeek', async () => {
    await configure('deepseek', null); const id = await item();
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion(JSON.stringify({ ...summary, hook: 42 })));
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledTimes(1);
    const saved = await env.DB.prepare('SELECT detail_summary,retry_count,ai_call_count FROM items WHERE id=?').bind(id).first<{detail_summary:string;retry_count:number;ai_call_count:number}>();
    expect(saved?.retry_count).toBe(0); expect(saved?.ai_call_count).toBe(1);
    expect(JSON.parse(saved!.detail_summary)).not.toHaveProperty('hook');
  });
  it('routes text to the fallback when the free Gemini minute quota is full', async () => {
    const now = Date.now();
    await env.DB.batch(Array.from({length:15},(_,i) => env.DB.prepare(`INSERT INTO ai_usage(id,operation_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose,state) VALUES(?,?,'google',?,1,1,0,?,'test','settled')`).bind(`m${i}`,`m${i}`,DEFAULT_MODELS.google,now-1000)));
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion());
    expect(await processItem(bindings, await item(), calls)).toBe('done');
    expect(String(calls.mock.calls[0][0])).toContain('/custom-engy/');
  });
  it('shares a 60-second cooldown with later items and restores primary at expiry', async () => {
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now);
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(429)).mockImplementation(async () => completion());
    await processItem(bindings, await item(), calls);
    expect((await getSettings(env.DB))?.ai_primary_cooldown_until).toBe(now + PRIMARY_COOLDOWN_MS);
    await processItem(bindings, await item(), calls);
    expect(String(calls.mock.calls[2][0]).endsWith(GATEWAY_ROUTES.engy.path)).toBe(true);
    vi.mocked(Date.now).mockReturnValue(now + PRIMARY_COOLDOWN_MS);
    await processItem(bindings, await item(), calls);
    expect(String(calls.mock.calls[3][0]).endsWith(GATEWAY_ROUTES.google.path)).toBe(true);
  });
  it.each([500, 502, 503, 599])('switches once after HTTP %s without a cooldown', async status => {
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(status)).mockImplementation(async () => completion());
    expect(await processItem(bindings, await item(), calls)).toBe('done');
    expect((await getSettings(env.DB))?.ai_primary_cooldown_until).toBe(0);
    await processItem(bindings, await item(), calls);
    expect(String(calls.mock.calls[2][0]).endsWith(GATEWAY_ROUTES.google.path)).toBe(true);
  });
  it.each(['network', 'timeout'])('switches once after %s failure without a cooldown', async kind => {
    if (kind === 'timeout') vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
    const calls = vi.fn<Fetcher>().mockImplementationOnce(async (_url, init) => {
      init?.signal?.throwIfAborted(); throw new Error('network disconnected');
    }).mockImplementation(async () => completion());
    expect(await processItem(bindings, await item(), calls)).toBe('done');
    expect(await rows()).toMatchObject([{ error: kind === 'timeout' ? 'ai_timeout' : 'ai_network_error' }, { service_slot: 'fallback' }]);
    expect((await getSettings(env.DB))?.ai_primary_cooldown_until).toBe(0);
  });
  it.each([400, 401, 402, 403, 413])('does not switch or retry configuration/input HTTP %s', async status => {
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValue(http(status));
    expect(await processItem(bindings, id, calls)).toBe('failed');
    expect(calls).toHaveBeenCalledOnce();
    expect(await env.DB.prepare('SELECT error,ai_retryable FROM items WHERE id=?').bind(id).first()).toEqual({ error: `ai_http_${status}`, ai_retryable: 0 });
  });
  it('recognizes Google RESOURCE_EXHAUSTED and does not let its body hide authentication errors', async () => {
    for (const status of [200, 400, 503]) {
      await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=0').run();
      const calls = vi.fn<Fetcher>().mockResolvedValueOnce(Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, { status }))
        .mockImplementation(async () => completion());
      expect(await processItem(bindings, await item(), calls)).toBe('done'); expect(calls).toHaveBeenCalledTimes(2);
    }
    await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=0').run();
    const calls = vi.fn<Fetcher>().mockResolvedValue(Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, { status: 403 }));
    expect(await processItem(bindings, await item(), calls)).toBe('failed'); expect(calls).toHaveBeenCalledOnce();
  });
  it.each(['none', 'missing-key', 'broken-key', 'unknown-price'])('counts the primary 429 when fallback is unavailable (%s)', async reason => {
    if (reason === 'none') await configure('google', null);
    if (reason === 'missing-key') await env.DB.prepare('UPDATE settings SET ai_fallback_api_key_encrypted=NULL').run();
    if (reason === 'broken-key') await env.DB.prepare("UPDATE settings SET ai_fallback_api_key_encrypted='invalid'").run();
    if (reason === 'unknown-price') await env.DB.prepare("UPDATE settings SET ai_fallback_model='unknown'").run();
    const calls = vi.fn<Fetcher>().mockResolvedValue(http(429));
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=0').run();
      await processItem(bindings, await item(), calls);
      expect((await getSettings(env.DB))?.ai_429_streak).toBe(i + 1);
    }
    expect(calls).toHaveBeenCalledTimes(2);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'gateway_429' });
  });
  it('counts fallback 429 once per operation, including cooldown, then latches the pause', async () => {
    const calls = vi.fn<Fetcher>().mockImplementation(async () => http(429));
    await processItem(bindings, await item(), calls);
    expect(await getSettings(env.DB)).toMatchObject({ ai_429_streak: 1, ai_paused: 0 });
    await processItem(bindings, await item('karakeep'), calls);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(await getSettings(env.DB)).toMatchObject({ ai_429_streak: 2, ai_pause_reason: 'gateway_429' });
    expect(await processItem(bindings, await item('karakeep'), calls)).toBe('deferred'); expect(calls).toHaveBeenCalledTimes(3);
  });
  it('does not reset the previous operation streak when primary fails before fallback 429', async () => {
    await env.DB.prepare('UPDATE settings SET ai_429_streak=1').run();
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(503)).mockResolvedValueOnce(http(429));
    await processItem(bindings, await item(), calls);
    expect(await getSettings(env.DB)).toMatchObject({ ai_429_streak: 2, ai_pause_reason: 'gateway_429' });
  });
  it('preserves a preceding fallback 429 through invalid output settlement until repair returns 429', async () => {
    await processItem(bindings, await item(), vi.fn<Fetcher>().mockResolvedValue(http(429)));
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(completion('invalid')).mockImplementationOnce(async () => {
      expect(await getSettings(env.DB)).toMatchObject({ ai_429_streak: 1 });
      expect((await rows()).at(-2)).toMatchObject({ state: 'settled', error: 'invalid_ai_output' });
      return http(429);
    });
    expect(await processItem(bindings, await item(), calls)).toBe('failed');
    expect(calls).toHaveBeenCalledTimes(2);
    expect(await getSettings(env.DB)).toMatchObject({ ai_429_streak: 2, ai_paused: 1, ai_pause_reason: 'gateway_429' });
  });
  it('tracks only the final successful repair outcome', async () => {
    await env.DB.prepare('UPDATE settings SET ai_429_streak=1,ai_primary_cooldown_until=?').bind(Date.now() + PRIMARY_COOLDOWN_MS).run();
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(completion('invalid')).mockImplementationOnce(async () => {
      expect((await getSettings(env.DB))?.ai_429_streak).toBe(1); return completion();
    });
    expect(await processItem(bindings, await item(), calls)).toBe('done');
    expect((await getSettings(env.DB))?.ai_429_streak).toBe(0);
  });
  it('reselects fallback atomically when another item starts cooldown after settings were read', async () => {
    let ready!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = store.modelPrice;
    vi.spyOn(store, 'modelPrice').mockImplementationOnce(async (...args) => { ready(); await gate; return original(...args); });
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValue(completion());
    const waiting = processItem(bindings, id, calls);
    await reached;
    try {
      await processItem(bindings, await item(), vi.fn<Fetcher>().mockResolvedValueOnce(http(429)).mockResolvedValue(completion()));
    } finally { release(); }
    expect(await waiting).toBe('done'); expect(calls).toHaveBeenCalledOnce();
    expect(String(calls.mock.calls[0][0]).endsWith(GATEWAY_ROUTES.engy.path)).toBe(true);
    expect(await env.DB.prepare('SELECT retry_count,ai_runs,ai_call_count FROM items WHERE id=?').bind(id).first())
      .toEqual({ retry_count: 0, ai_runs: 1, ai_call_count: 1 });
    expect((await rows()).filter(row => row.item_id === id)).toMatchObject([{ service_slot: 'fallback' }]);
  });
  it('preserves primary-only operation during cooldown when no fallback is configured', async () => {
    await configure('google', null);
    await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=?').bind(Date.now() + PRIMARY_COOLDOWN_MS).run();
    const id = await item(), calls = vi.fn<Fetcher>().mockImplementation(async () => completion());
    expect(await processItem(bindings, id, calls)).toBe('done'); expect(calls).toHaveBeenCalledOnce();
    expect(await rows()).toMatchObject([{ service_slot: 'primary' }]);
  });
  it('does not pause for an unused expensive primary reservation rejected by cooldown', async () => {
    const id = await item();
    await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=?').bind(Date.now() + PRIMARY_COOLDOWN_MS).run();
    const r = { itemId: id, operationId: 'cooldown-budget', provider: 'google' as const, model: DEFAULT_MODELS.google,
      input: 100, output: 1800, cost: 3, version: 0, purpose: 'summary' as const };
    expect(await reserveUsage(env.DB, { ...r, id: 'unused-primary', slot: 'primary' })).toBe(false);
    expect((await getSettings(env.DB))?.ai_paused).toBe(0);
    expect(await reserveUsage(env.DB, { ...r, id: 'cheaper-fallback', slot: 'fallback', provider: 'engy', model: DEFAULT_MODELS.engy, cost: 0.001 })).toBe(true);
    expect(await env.DB.prepare('SELECT ai_call_count FROM items WHERE id=?').bind(id).first('ai_call_count')).toBe(1);
  });
  it('requires a second cost reservation and counts unserved primary 429 if the budget rejects fallback', async () => {
    // Google now reserves $0 and engy is cheaper; the paid fallback still needs
    // its own affordable reservation. Keep this boundary below engy's estimate.
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=0.00001').run();
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValue(http(429));
    await processItem(bindings, id, calls);
    expect(calls).toHaveBeenCalledOnce(); expect(await rows()).toHaveLength(1);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'cost_limit', ai_429_streak: 1 });
    expect(await env.DB.prepare('SELECT ai_claim_id,status FROM items WHERE id=?').bind(id).first()).toEqual({ ai_claim_id: null, status: 'failed' });
  });
  it('reserves again for fallback repair and refuses it if the previous calls exhaust the budget', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(503)).mockImplementation(async () => {
      const cost = (await env.DB.prepare('SELECT SUM(estimated_cost) AS cost FROM ai_usage').first<{ cost: number }>())!.cost;
      await env.DB.prepare('UPDATE settings SET cost_limit_1h=?').bind(cost + 0.00001).run();
      return completion('invalid JSON', null);
    });
    await processItem(bindings, await item(), calls);
    expect(calls).toHaveBeenCalledTimes(2); expect(await rows()).toHaveLength(2);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'cost_limit' });
  });
  it('does not call fallback after the global stop or config version changes during the primary request', async () => {
    for (const change of ['stop', 'version']) {
      await configure(); await env.DB.prepare('UPDATE settings SET ai_paused=0,ai_pause_reason=NULL,ai_primary_cooldown_until=0').run();
      const calls = vi.fn<Fetcher>().mockImplementation(async () => {
        await env.DB.prepare(change === 'stop' ? "UPDATE settings SET ai_paused=1,ai_pause_reason='gateway_429'" : 'UPDATE settings SET ai_config_version=ai_config_version+1').run();
        return http(429);
      });
      await processItem(bindings, await item(), calls); expect(calls).toHaveBeenCalledOnce();
    }
  });
  it('does not duplicate primary/fallback calls for concurrent deliveries of one item', async () => {
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(429)).mockImplementation(async () => completion());
    await Promise.all(Array.from({ length: 6 }, () => processItem(bindings, id, calls)));
    expect(calls).toHaveBeenCalledTimes(2); expect(await rows()).toHaveLength(2);
  });
  it('ends automatic retries after failed fallback repair and permits a fresh manual request', async () => {
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(503)).mockImplementation(async () => completion('invalid'));
    expect(await processItem(bindings, id, calls)).toBe('failed');
    expect(await processItem(bindings, id, calls)).toBe('skip'); expect(calls).toHaveBeenCalledTimes(3);
    expect(await env.DB.prepare('SELECT error,ai_retryable,ai_call_count FROM items WHERE id=?').bind(id).first())
      .toEqual({ error: 'invalid_ai_output', ai_retryable: 0, ai_call_count: 3 });
    await requestResummary(bindings, id);
    expect(await env.DB.prepare('SELECT ai_call_count,retry_count FROM items WHERE id=?').bind(id).first()).toEqual({ ai_call_count: 0, retry_count: 0 });
    calls.mockReset().mockResolvedValue(completion());
    expect(await processItem(bindings, id, calls)).toBe('done'); expect(calls).toHaveBeenCalledOnce();
    expect((await rows()).every(r => r.exempt_limits === 0)).toBe(true);
  });
  it.each(['deepseek', 'engy'] as const)('bounds primary + %s fallback + one repair at three calls', async provider => {
    await configure('google', provider);
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(429)).mockResolvedValueOnce(completion('invalid JSON')).mockResolvedValueOnce(completion('still invalid JSON'));
    const id = await item(); expect(await processItem(bindings, id, calls)).toBe('failed');
    expect(calls).toHaveBeenCalledTimes(3); expect(await rows()).toHaveLength(3);
    expect(await usageStatus(env.DB)).toMatchObject({ today: 1, hour: { fallback_operations: 1 } });
  });
  it('does not fail over invalid primary output or a failed primary repair', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValue(completion('invalid'));
    await processItem(bindings, await item(), calls); expect(calls).toHaveBeenCalledOnce();
    await configure('deepseek', 'engy'); calls.mockReset().mockResolvedValueOnce(completion('invalid')).mockResolvedValueOnce(http(503));
    await processItem(bindings, await item(), calls); expect(calls).toHaveBeenCalledTimes(2);
    expect(calls.mock.calls.every(([url]) => String(url).endsWith(GATEWAY_ROUTES.deepseek.path))).toBe(true);
  });
  it('stops on unknown fallback usage without repair and retains both estimates', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(429)).mockResolvedValueOnce(completion('invalid', { prompt_tokens: 10, completion_tokens: 1, unrecognized: 0 }));
    await processItem(bindings, await item('karakeep'), calls);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect(await rows()).toMatchObject([{ state: 'uncertain' }, { state: 'uncertain', error: 'usage_unrecognized' }]);
  });
  it('keeps the imported first-operation exemption on fallback and repair, but ends retries on failure', async () => {
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=0,cost_limit_24h=0,daily_limit=0,ai_paused=1,ai_pause_reason=\'cost_limit\'').run();
    const id = await item('karakeep'), calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(429))
      .mockResolvedValueOnce(completion('invalid')).mockResolvedValueOnce(completion('invalid'));
    expect(await processItem(bindings, id, calls)).toBe('failed');
    expect(await rows()).toMatchObject([{ exempt_limits: 1 }, { exempt_limits: 1 }, { exempt_limits: 1 }]);
    expect(await processItem(bindings, id, calls)).toBe('skip'); expect(calls).toHaveBeenCalledTimes(3);
  });
  it('keeps engy JSON format rejection permanent without a second fallback or format negotiation', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(503)).mockResolvedValueOnce(http(400)), id = await item();
    expect(await processItem(bindings, id, calls)).toBe('failed'); expect(calls).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare('SELECT error FROM items WHERE id=?').bind(id).first('error')).toBe('ai_http_400');
    expect((await getSettings(env.DB))?.ai_paused).toBe(0);
  });
  it('pauses all AI on fallback engy 402 and blocks further imports', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(http(503)).mockResolvedValueOnce(http(402));
    expect(await processItem(bindings, await item(), calls)).toBe('failed');
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'ai_payment_required' });
    expect(await processItem(bindings, await item('karakeep'), calls)).toBe('deferred'); expect(calls).toHaveBeenCalledTimes(2);
  });
  it('enforces an atomic hard ceiling of three reservations per summary operation', async () => {
    const id = await item(), operationId = 'bounded-operation';
    const r = { itemId: id, operationId, provider: 'google' as const, model: DEFAULT_MODELS.google, input: 100, output: 1800, cost: 0.001, version: 0, purpose: 'summary' as const };
    expect(await reserveUsage(env.DB, { ...r, id: 'first' })).toBe(true);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserveUsage(env.DB, { ...r, id: `next-${i}`, continuation: true })));
    expect(results.filter(Boolean)).toHaveLength(2); expect(await rows()).toHaveLength(3);
  });
  it('caps cumulative automatic primary calls and repairs at four across operations', async () => {
    await configure('deepseek', null);
    const id = await item(), calls = vi.fn<Fetcher>().mockImplementation(async () => completion('invalid'));
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await processItem(bindings, id, calls)).toBe('failed');
    expect(await processItem(bindings, id, calls)).toBe('skip');
    expect(calls).toHaveBeenCalledTimes(MAX_AI_CALLS_PER_ITEM);
    expect(await env.DB.prepare('SELECT ai_call_count,ai_retryable,retry_count FROM items WHERE id=?').bind(id).first())
      .toEqual({ ai_call_count: MAX_AI_CALLS_PER_ITEM, ai_retryable: 0, retry_count: 2 });
  });
  it('atomically admits only the last remaining item call and fails before any fifth call', async () => {
    const id = await item();
    await env.DB.prepare('UPDATE items SET ai_call_count=? WHERE id=?').bind(MAX_AI_CALLS_PER_ITEM - 1, id).run();
    const r = { itemId: id, provider: 'google' as const, model: DEFAULT_MODELS.google, input: 100, output: 1800, cost: 0.001, version: 0, purpose: 'summary' as const };
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserveUsage(env.DB, { ...r, id: `last-${i}`, operationId: `last-${i}` })));
    expect(results.filter(Boolean)).toHaveLength(1);
    await env.DB.prepare("UPDATE items SET status='failed',ai_claim_id=NULL WHERE id=?").bind(id).run();
    const calls = vi.fn<Fetcher>();
    expect(await processItem(bindings, id, calls)).toBe('failed'); expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT error,ai_retryable FROM items WHERE id=?').bind(id).first())
      .toEqual({ error: 'ai_item_call_limit', ai_retryable: 0 });
  });
  it('denies a repair that would exceed the cumulative ceiling', async () => {
    await configure('deepseek', null);
    const id = await item();
    await env.DB.prepare('UPDATE items SET ai_call_count=? WHERE id=?').bind(MAX_AI_CALLS_PER_ITEM - 1, id).run();
    const calls = vi.fn<Fetcher>().mockResolvedValue(completion('invalid'));
    expect(await processItem(bindings, id, calls)).toBe('failed'); expect(calls).toHaveBeenCalledOnce();
    expect(await env.DB.prepare('SELECT error,ai_retryable FROM items WHERE id=?').bind(id).first())
      .toEqual({ error: 'ai_item_call_limit', ai_retryable: 0 });
  });
  it('does not retry an interrupted fallback operation on recovery', async () => {
    const id = await item(), now = Date.now();
    await reserveUsage(env.DB, { id: 'interrupted', itemId: id, operationId: 'interrupted', provider: 'engy', slot: 'fallback',
      model: DEFAULT_MODELS.engy, input: 100, output: 1800, cost: 0.001, version: 0, purpose: 'summary' }, now - AI_LEASE_MS - 1);
    await recoverProcessing(env.DB, now);
    expect(await env.DB.prepare('SELECT status,error,ai_retryable,ai_call_count FROM items WHERE id=?').bind(id).first())
      .toEqual({ status: 'failed', error: 'processing_interrupted', ai_retryable: 0, ai_call_count: 1 });
  });
  it('atomically limits migration exemptions to the lifetime estimated budget without refunds', async () => {
    await env.DB.prepare('UPDATE settings SET daily_limit=0,cost_limit_1h=0,cost_limit_24h=0').run();
    const ids = await Promise.all([item('karakeep'), item('karakeep')]);
    const r = { provider: 'google' as const, model: DEFAULT_MODELS.google, input: 100, output: 1800,
      cost: MIGRATION_EXEMPT_BUDGET_USD * 0.6, version: 0, purpose: 'summary' as const };
    const results = await Promise.all(ids.map((id, i) => reserveUsage(env.DB, { ...r, id: `import-${i}`, operationId: `import-${i}`, itemId: id })));
    expect(results.filter(Boolean)).toHaveLength(1);
    const admitted = (await rows())[0];
    await settleUsage(env.DB, String(admitted.id), { input: 1, output: 1, cached: 0 }, BUILTIN_PRICES.google[DEFAULT_MODELS.google]);
    expect(await env.DB.prepare('SELECT migration_exempt_reserved_cost FROM settings').first('migration_exempt_reserved_cost')).toBe(r.cost);
    const id = await item('karakeep');
    expect(await reserveUsage(env.DB, { ...r, cost: MIGRATION_EXEMPT_BUDGET_USD * 0.5, id: 'over-budget', operationId: 'over-budget', itemId: id }, Date.now() + 86400000)).toBe(false);
    expect(await rows()).toHaveLength(1);
  });
  it('returns migration continuations and later imports to normal limits at the exact budget', async () => {
    const id = await item('karakeep');
    const r = { itemId: id, operationId: 'import', provider: 'google' as const, model: DEFAULT_MODELS.google,
      input: 100, output: 1800, cost: MIGRATION_EXEMPT_BUDGET_USD, version: 0, purpose: 'summary' as const };
    expect(await reserveUsage(env.DB, { ...r, id: 'import' })).toBe(true);
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=2,cost_limit_24h=2').run();
    expect(await reserveUsage(env.DB, { ...r, id: 'ordinary-continuation', cost: 0.01, continuation: true })).toBe(true);
    expect(await reserveUsage(env.DB, { ...r, id: 'ordinary-import', operationId: 'later', itemId: await item('karakeep'), cost: 0.01 })).toBe(true);
    expect(await rows()).toMatchObject([{ exempt_limits: 1 }, { exempt_limits: 0 }, { exempt_limits: 0 }]);
    await env.DB.prepare("UPDATE settings SET ai_paused=1,ai_pause_reason='cost_limit'").run();
    await item('karakeep');
    expect(await requeuePending(bindings)).toBe(0);
  });
  it('requires a normal daily slot when the migration budget runs out during an operation', async () => {
    const id = await item('karakeep');
    const r = { itemId: id, operationId: 'daily-migration', provider: 'google' as const, model: DEFAULT_MODELS.google,
      input: 100, output: 1800, cost: MIGRATION_EXEMPT_BUDGET_USD, version: 0, purpose: 'summary' as const };
    await env.DB.prepare('UPDATE settings SET daily_limit=0,cost_limit_1h=2,cost_limit_24h=2').run();
    expect(await reserveUsage(env.DB, { ...r, id: 'daily-migration' })).toBe(true);
    expect(await reserveUsage(env.DB, { ...r, id: 'daily-denied', cost: 0.01, continuation: true })).toBe(false);
    await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
    expect(await reserveUsage(env.DB, { ...r, id: 'daily-admitted', cost: 0.01, continuation: true })).toBe(true);
    expect(await reserveUsage(env.DB, { ...r, id: 'daily-already-counted', cost: 0.01, continuation: true })).toBe(true);
    expect(await usageStatus(env.DB)).toMatchObject({ today: 1, today_limited: 1 });
  });
  it('accepts engy cached tokens and rejects unknown usage', () => {
    expect(readUsage('engy', { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 70 } })).toEqual({ input: 100, cached: 70, output: 20 });
    expect(() => readUsage('engy', { prompt_tokens: 1, completion_tokens: 1, extra: 0 })).toThrow('usage_unrecognized');
    expect(requestBody('engy', DEFAULT_MODELS.engy, [], 64, true)).toMatchObject({ chat_template_kwargs: { thinking: false }, response_format: { type: 'json_object' } });
  });
});

