import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PRICES, DEFAULT_MODELS, estimatedCost, GOOGLE_FREE_TIER_PRICE, isGoogleFreeTier, tokenCost, validPrice } from '../src/server/ai/model';
import { gatewayCall } from '../src/server/ai/gateway';
import { getSettings, modelPrice, reserveUsage, settleUsage, usageStatus, type Reservation } from '../src/server/ai/store';
import { processItem } from '../src/server/ai/process';
import { encrypt } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { dedupeKey } from '../src/shared/url';
import { mockQueue } from './queue-mock';

afterEach(() => vi.restoreAllMocks());
const secret = btoa('z'.repeat(32));
const bindings: Bindings = { ...env, JOBS: mockQueue(), RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173', SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'fixture-token', CF_ACCOUNT_ID: 'fixture-account', AI_GATEWAY_ID: 'fixture-gateway' };
const summary = { title: '記事の日本語タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'], summary: '記事の日本語要約です。', tags: ['技術'], list_ids: [] };
const completion = () => Response.json({ choices: [{ message: { content: JSON.stringify(summary) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
async function configure() {
  await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model='gemini-3.5-flash-lite',
    ai_api_key_encrypted=?,ai_fallback_provider=NULL,cost_limit_1h=0,cost_limit_24h=0 WHERE id=1`)
    .bind(await encrypt('fixture-google-key', secret)).run();
}
async function item() {
  const id = crypto.randomUUID(), url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,created_at,dedupe_key)
    VALUES(?,?,?,'web','web','記事の本文です。','done','pending',?,?)`).bind(id, url, url, Date.now(), dedupeKey(url)).run();
  return id;
}
const r = (id: string): Reservation => ({ id, operationId: id, itemId: null, provider: 'google', model: DEFAULT_MODELS.google,
  input: 100, output: 64, cost: 0, version: 0, purpose: 'test', accounting: 'google_free_tier' });

describe('explicit Google free-tier accounting and engy prices', () => {
  it('uses a Google-only free policy without relaxing ordinary price validation', async () => {
    expect(await modelPrice(env.DB, 'google', DEFAULT_MODELS.google)).toEqual(GOOGLE_FREE_TIER_PRICE);
    expect(await modelPrice(env.DB, 'google', 'another-gemini-model')).toEqual(GOOGLE_FREE_TIER_PRICE);
    expect(isGoogleFreeTier('google', GOOGLE_FREE_TIER_PRICE)).toBe(true);
    expect(validPrice(GOOGLE_FREE_TIER_PRICE)).toBe(false);
    for (const provider of ['openai', 'engy', 'deepseek'] as const) {
      expect(isGoogleFreeTier(provider, GOOGLE_FREE_TIER_PRICE)).toBe(false);
      await expect(gatewayCall(bindings, provider, 'fixture-key', {}, GOOGLE_FREE_TIER_PRICE, vi.fn())).rejects.toThrow('invalid_model_price');
    }
    expect(estimatedCost(50000, 1800, GOOGLE_FREE_TIER_PRICE)).toBe(0);
    expect(tokenCost({ input: 50000, output: 1800, cached: 100 }, GOOGLE_FREE_TIER_PRICE)).toBe(0);
  });
  it('preserves paid Google overrides, applies them before the free policy, and rejects tiny/zero prices', async () => {
    await env.DB.prepare(`INSERT INTO ai_model_prices VALUES('google',?,0.3,0.03,0.3,2.5)`).bind(DEFAULT_MODELS.google).run();
    const price = (await modelPrice(env.DB, 'google', DEFAULT_MODELS.google))!;
    expect(price).toEqual({ input_per_mtok: 0.3, cached_input_per_mtok: 0.03, cache_write_per_mtok: 0.3, output_per_mtok: 2.5 });
    expect(estimatedCost(1000, 100, price)).toBeGreaterThan(0);
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      expect(JSON.parse(new Headers(init?.headers).get('cf-aig-custom-cost')!).per_token_in).toBe(0.3 / 1e6);
      return completion();
    });
    await gatewayCall(bindings, 'google', 'fixture-key', {}, price, calls);
    for (const input of [0, 0.000001]) {
      expect(validPrice({ ...price, input_per_mtok: input, cached_input_per_mtok: 0 })).toBe(false);
      await expect(env.DB.prepare(`INSERT INTO ai_model_prices VALUES('google','bad',?,0,0.3,2.5)`).bind(input).run()).rejects.toThrow();
    }
  });
  it('sends zero Gateway cost, keeps token usage and counts summary calls with zero dollar caps', async () => {
    await configure();
    const id = await item(), log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      expect(JSON.parse(new Headers(init?.headers).get('cf-aig-custom-cost')!)).toEqual({ per_token_in: 0, per_token_out: 0, per_cache_read_token: 0, per_cache_write_token: 0 });
      expect(await env.DB.prepare('SELECT state,estimated_cost FROM ai_usage').first()).toEqual({ state: 'reserved', estimated_cost: 0 });
      return completion();
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(await env.DB.prepare('SELECT state,input_tokens,output_tokens,estimated_cost FROM ai_usage').first()).toEqual({ state: 'settled', input_tokens: 100, output_tokens: 10, estimated_cost: 0 });
    expect(await usageStatus(env.DB)).toMatchObject({ today: 1, hour: { calls: 1, estimated_cost: 0 } });
    expect(log).toHaveBeenCalledOnce(); expect(JSON.parse(log.mock.calls[0][0]).reason).toBe('ok');
  });
  it('requires an explicit Google policy for zero-cost admission', async () => {
    expect(await reserveUsage(env.DB, { ...r('unmarked'), accounting: undefined })).toBe(false);
    expect(await reserveUsage(env.DB, { ...r('other'), provider: 'engy' })).toBe(false);
    expect(await reserveUsage(env.DB, { ...r('negative'), cost: -1 })).toBe(false);
    expect(await reserveUsage(env.DB, r('marked'))).toBe(true);
  });
  it('retains the shared three-per-minute and twenty-per-hour connection-test limits at zero cost', async () => {
    const now = Date.now();
    for (let minute = 0; minute < 6; minute++) {
      for (let n = 0; n < 3; n++) expect(await reserveUsage(env.DB, r(`past-${minute}-${n}`), now - (6 - minute) * 61000)).toBe(true);
    }
    expect(await reserveUsage(env.DB, r('current-1'), now)).toBe(true);
    expect(await reserveUsage(env.DB, r('current-2'), now)).toBe(true);
    expect(await reserveUsage(env.DB, r('hourly-limit'), now)).toBe(false);
    await env.DB.prepare('DELETE FROM ai_usage').run();
    for (let n = 0; n < 3; n++) expect(await reserveUsage(env.DB, r(`minute-${n}`), now)).toBe(true);
    expect(await reserveUsage(env.DB, r('minute-limit'), now)).toBe(false);
  });
  it('still enforces daily and per-item call limits for free summaries', async () => {
    await configure(); const calls = vi.fn<Fetcher>().mockImplementation(async () => completion());
    await env.DB.prepare('UPDATE settings SET daily_limit=0').run();
    expect(await processItem(bindings, await item(), calls)).toBe('deferred');
    expect(calls).not.toHaveBeenCalled();
    await env.DB.prepare('UPDATE settings SET daily_limit=100').run();
    const id = await item();
    await env.DB.prepare('UPDATE items SET ai_call_count=4 WHERE id=?').bind(id).run();
    expect(await processItem(bindings, id, calls)).toBe('failed'); expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT error FROM items WHERE id=?').bind(id).first('error')).toBe('ai_item_call_limit');
  });
  it('still latches 429 and unknown usage with $0 reservations', async () => {
    for (const id of ['429-one', '429-two']) {
      expect(await reserveUsage(env.DB, r(id))).toBe(true);
      await settleUsage(env.DB, id, null, GOOGLE_FREE_TIER_PRICE, 'gateway_429');
    }
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'gateway_429' });
    expect(await reserveUsage(env.DB, r('paused'))).toBe(false);
    await env.DB.prepare('UPDATE settings SET ai_paused=0,ai_pause_reason=NULL,ai_429_streak=0').run();
    expect(await reserveUsage(env.DB, r('unknown'))).toBe(true);
    await settleUsage(env.DB, 'unknown', null, GOOGLE_FREE_TIER_PRICE, 'usage_unrecognized', true, ['usage.future_tokens']);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect(await env.DB.prepare(`SELECT estimated_cost,state FROM ai_usage WHERE id='unknown'`).first()).toEqual({ estimated_cost: 0, state: 'uncertain' });
  });
  it('uses engy live displayed prices independently of DeepSeek direct prices', async () => {
    const price = (await modelPrice(env.DB, 'engy', DEFAULT_MODELS.engy))!;
    expect(price).toEqual({ input_per_mtok: 0.03, cached_input_per_mtok: 0.006, cache_write_per_mtok: 0.03, output_per_mtok: 0.12 });
    expect(BUILTIN_PRICES.deepseek[DEFAULT_MODELS.deepseek].input_per_mtok).toBe(0.3);
    expect(tokenCost({ input: 100, cached: 60, output: 20 }, price)).toBeCloseTo(0.00000396, 12);
  });
  it('bounds stored diagnostics and preserves the first anomalous paths on later settlement', async () => {
    await reserveUsage(env.DB, r('bounded'));
    expect(await env.DB.prepare(`SELECT unknown_usage_paths FROM ai_usage WHERE id='bounded'`).first('unknown_usage_paths')).toBeNull();
    for (const invalid of ['not-json', '{}', JSON.stringify(['x'.repeat(2200)])]) {
      await expect(env.DB.prepare(`UPDATE ai_usage SET unknown_usage_paths=? WHERE id='bounded'`).bind(invalid).run()).rejects.toThrow();
    }
    await settleUsage(env.DB, 'bounded', null, GOOGLE_FREE_TIER_PRICE, 'usage_unrecognized', true, ['usage.cost']);
    await settleUsage(env.DB, 'bounded', { input: 10, output: 1, cached: 0 }, GOOGLE_FREE_TIER_PRICE);
    expect(await env.DB.prepare(`SELECT error,unknown_usage_paths FROM ai_usage WHERE id='bounded'`).first())
      .toEqual({ error: 'usage_unrecognized', unknown_usage_paths: '["usage.cost"]' });
  });
});

describe('built-in Gemini free tier', () => {
  it('treats gemini-3.1-flash-lite as Google free tier', async () => {
    const { BUILTIN_PRICES, GOOGLE_FREE_TIER_PRICE } = await import('../src/server/ai/model');
    expect(BUILTIN_PRICES.google['gemini-3.1-flash-lite']).toEqual(GOOGLE_FREE_TIER_PRICE);
  });
});
