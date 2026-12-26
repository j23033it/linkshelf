import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PRICES, DEFAULT_MODEL, estimatedCost, tokenCost, validPrice } from '../src/server/ai/model';
import { gatewayCall, requestBody } from '../src/server/ai/gateway';
import { getSettings, modelPrice, reserveUsage, settleUsage, usageStatus, type Reservation } from '../src/server/ai/store';
import { processItem } from '../src/server/ai/process';
import { encrypt } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { dedupeKey } from '../src/shared/url';
import { mockQueue } from './queue-mock';

afterEach(() => vi.restoreAllMocks());
it('集計週を日本時間の月曜0時に切り替え、当週の確保分も含める', async () => {
  const monday = Date.parse('2026-12-28T00:00:00+09:00');
  const next = monday + 7 * 86400000;
  for (const [time, cost] of [[monday - 1, 1], [monday, 2], [next - 1, 4]] as const) {
    await env.DB.prepare(`INSERT INTO ai_usage(id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,state)
      VALUES(?,'openai','test',1,1,?,?,'reserved')`).bind(String(time), cost, time).run();
  }
  expect((await usageStatus(env.DB, monday)).week_cost).toBe(2);
  expect((await usageStatus(env.DB, next - 1)).week_cost).toBe(6);
  expect((await usageStatus(env.DB, next)).week_cost).toBe(0);
});

const secret = btoa('z'.repeat(32));
const bindings: Bindings = { ...env, JOBS: mockQueue(), RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173', SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'fixture-token', CF_ACCOUNT_ID: 'fixture-account', AI_GATEWAY_ID: 'fixture-gateway' };
const summary = { title: '記事の日本語タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'], summary: '記事の日本語要約です。', tags: ['技術'], list_ids: [] };
const completion = () => Response.json({
  candidates: [{ content: { parts: [{ text: JSON.stringify(summary) }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, thoughtsTokenCount: 50, cachedContentTokenCount: 200, totalTokenCount: 1150, serviceTier: 'standard' },
});
async function configure() {
  await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model='gemini-helium',ai_thinking_level='low',ai_api_key_encrypted=? WHERE id=1`)
    .bind(await encrypt('fixture-google-key', secret)).run();
}
async function item() {
  const id = crypto.randomUUID(), url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,created_at,dedupe_key)
    VALUES(?,?,?,'web','web','記事の本文です。','done','pending',?,?)`).bind(id, url, url, Date.now(), dedupeKey(url)).run();
  return id;
}
const r = (id: string, cost = 0.01): Reservation => ({
  id, operationId: id, itemId: null, model: DEFAULT_MODEL,
  input: 100, output: 256, cost, version: 0, purpose: 'test',
});

describe('Gemini Helium paid-tier pricing and fail-closed accounting', () => {
  it('uses built-in Gemini Helium paid prices and rejects unknown models fail-closed', async () => {
    expect(await modelPrice(env.DB, DEFAULT_MODEL)).toEqual(BUILTIN_PRICES.google[DEFAULT_MODEL]);
    expect(await modelPrice(env.DB, 'unknown-gemini-model')).toBeNull();
    const zeroPrice = { input_per_mtok: 0, cached_input_per_mtok: 0, cache_write_per_mtok: 0, output_per_mtok: 0 };
    expect(validPrice(zeroPrice)).toBe(false);
    const body = requestBody([{ role: 'user', content: 'hi' }], 256, 'low', true);
    await expect(gatewayCall(bindings, DEFAULT_MODEL, 'fixture-key', body, zeroPrice, vi.fn())).rejects.toThrow('invalid_model_price');
  });
  it('applies stored paid overrides before built-in prices and rejects zero/tiny overrides', async () => {
    await env.DB.prepare(`INSERT INTO ai_model_prices VALUES('google',?,2.0,0.1,2.0,10.0)`).bind(DEFAULT_MODEL).run();
    const price = (await modelPrice(env.DB, DEFAULT_MODEL))!;
    expect(price).toEqual({ input_per_mtok: 2.0, cached_input_per_mtok: 0.1, cache_write_per_mtok: 2.0, output_per_mtok: 10.0 });
    expect(estimatedCost(1000, 100, price)).toBeCloseTo(0.003, 10);
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      expect(JSON.parse(new Headers(init?.headers).get('cf-aig-custom-cost')!)).toEqual({
        per_token_in: 2.0 / 1e6, per_token_out: 10.0 / 1e6, per_cache_read_token: 0.1 / 1e6, per_cache_write_token: 2.0 / 1e6,
      });
      return completion();
    });
    await gatewayCall(bindings, DEFAULT_MODEL, 'fixture-key', requestBody([{ role: 'user', content: 'hi' }], 256, 'low'), price, calls);
    for (const input of [0, 0.000001]) {
      expect(validPrice({ ...price, input_per_mtok: input, cached_input_per_mtok: 0 })).toBe(false);
      await expect(env.DB.prepare(`INSERT INTO ai_model_prices VALUES('google','bad',?,0,2.0,10.0)`).bind(input).run()).rejects.toThrow();
    }
  });
  it('sends Helium Gateway custom cost, bills thinking tokens at output rate, and settles cached input discount', async () => {
    await configure();
    const id = await item(), log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      expect(JSON.parse(new Headers(init?.headers).get('cf-aig-custom-cost')!)).toEqual({
        per_token_in: price.input_per_mtok / 1e6,
        per_token_out: price.output_per_mtok / 1e6,
        per_cache_read_token: price.cached_input_per_mtok / 1e6,
        per_cache_write_token: price.cache_write_per_mtok / 1e6,
      });
      return completion();
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    const expectedCost = tokenCost({ input: 1000, cached: 200, output: 150 }, price);
    const row = await env.DB.prepare('SELECT state,input_tokens,cached_input_tokens,output_tokens,estimated_cost FROM ai_usage').first<{ state: string; input_tokens: number; cached_input_tokens: number; output_tokens: number; estimated_cost: number }>();
    expect(row).toMatchObject({ state: 'settled', input_tokens: 1000, cached_input_tokens: 200, output_tokens: 150 });
    expect(row!.estimated_cost).toBeCloseTo(expectedCost, 10);
    expect(await usageStatus(env.DB)).toMatchObject({ today: 1, hour: { calls: 1 } });
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ service: 'google', model: DEFAULT_MODEL, reason: 'ok' });
  });
  it('rejects zero or negative reservation costs fail-closed', async () => {
    expect(await reserveUsage(env.DB, r('zero', 0))).toBe(false);
    expect(await reserveUsage(env.DB, r('negative', -1))).toBe(false);
    expect(await reserveUsage(env.DB, r('positive', 0.001))).toBe(true);
  });
  it('enforces daily, cost, and per-item call limits', async () => {
    await configure();
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion());
    await env.DB.prepare('UPDATE settings SET daily_limit=0').run();
    expect(await processItem(bindings, await item(), calls)).toBe('deferred');
    expect(calls).not.toHaveBeenCalled();
    await env.DB.prepare('UPDATE settings SET daily_limit=100,cost_limit_1h=0').run();
    expect(await processItem(bindings, await item(), calls)).toBe('deferred');
    expect(calls).not.toHaveBeenCalled();
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'cost_limit' });
    await env.DB.prepare('UPDATE settings SET ai_paused=0,ai_pause_reason=NULL,cost_limit_1h=0.5').run();
    const id = await item();
    await env.DB.prepare('UPDATE items SET ai_call_count=4 WHERE id=?').bind(id).run();
    expect(await processItem(bindings, id, calls)).toBe('failed');
    expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT error FROM items WHERE id=?').bind(id).first('error')).toBe('ai_item_call_limit');
  });
  it('bounds stored diagnostics and preserves the first anomalous paths on later settlement', async () => {
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    await reserveUsage(env.DB, r('bounded', 0.01));
    expect(await env.DB.prepare(`SELECT unknown_usage_paths FROM ai_usage WHERE id='bounded'`).first('unknown_usage_paths')).toBeNull();
    for (const invalid of ['not-json', '{}', JSON.stringify(['x'.repeat(2200)])]) {
      await expect(env.DB.prepare(`UPDATE ai_usage SET unknown_usage_paths=? WHERE id='bounded'`).bind(invalid).run()).rejects.toThrow();
    }
    await settleUsage(env.DB, 'bounded', null, price, 'usage_unrecognized', true, ['usageMetadata.cost']);
    await settleUsage(env.DB, 'bounded', { input: 10, output: 1, cached: 0 }, price);
    expect(await env.DB.prepare(`SELECT error,unknown_usage_paths,estimated_cost FROM ai_usage WHERE id='bounded'`).first())
      .toEqual({ error: 'usage_unrecognized', unknown_usage_paths: '["usageMetadata.cost"]', estimated_cost: 0.01 });
  });
});
