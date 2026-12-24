import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { MAX_TEXT_LENGTH } from '../src/server/content/types';
import { AI_LEASE_MS, processItem, recoverProcessing, saveSummary, summaryMessages, type AiItem } from '../src/server/ai/process';
import { getSettings, modelPrice, reserveUsage, settleUsage, usageStatus, type Reservation } from '../src/server/ai/store';
import { ADDENDUM_SCHEMA, BUILTIN_PRICES, DEFAULT_MODEL, estimatedCost, type ThinkingLevel } from '../src/server/ai/model';
import { estimateInputTokens, gatewayCall, maxOutputTokensFor, requestBody } from '../src/server/ai/gateway';
import { dedupeKey } from '../src/shared/url';
import { mockQueue } from './queue-mock';

const jobs = mockQueue();
const secret = btoa('a'.repeat(32)); // Test-only encryption key.
const bindings: Bindings = {
  ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173', SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'test-gateway-token', CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway',
};
const valid = {
  title: '記事の内容を表す日本語タイトルです',
  points: ['最初の要点です', '次の要点です', '最後の要点です'],
  summary: 'これは日本語の記事の要約本文です。',
  tags: ['技術'],
  list_ids: [] as string[],
};
const quote = (post_id: string, text: string) => ({ post_id, text, url: 'https://x.com/a/status/' + post_id, author: { name: 'A', screen_name: 'a' } });
const completion = (
  content = JSON.stringify(valid),
  usageMetadata: unknown = { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150, serviceTier: 'standard' },
  finishReason = 'STOP',
) => Response.json({
  candidates: [{ content: { parts: [{ text: content }] }, finishReason }],
  usageMetadata,
});
const stored = (id: string) => env.DB.prepare('SELECT * FROM items WHERE id=?').bind(id).first<AiItem & { error: string; detail_summary: string }>();
async function configure(thinkingLevel: ThinkingLevel = 'low') {
  await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model=?,ai_thinking_level=?,ai_api_key_encrypted=? WHERE id=1`)
    .bind(DEFAULT_MODEL, thinkingLevel, await encrypt('test-provider-key', secret)).run();
}
async function item(id = crypto.randomUUID(), source = 'web', status = 'pending') {
  const url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,created_at,dedupe_key)
    VALUES(?,?,?,'web',?,'ページの本文です。','done',?,?,?)`).bind(id, url, url, source, status, Date.now(), dedupeKey(url)).run();
  return id;
}
const reservation = (id: string, itemId: string | null, cost = 0.1, purpose: 'summary' | 'test' = 'summary'): Reservation => ({
  id, itemId, operationId: id, model: DEFAULT_MODEL, input: 1000, output: 2048, cost, version: 0, purpose,
});

describe('D1 AI cost reservations, execution and recovery', () => {
  beforeEach(async () => { await configure(); vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External calls must be mocked')); });
  afterEach(() => vi.restoreAllMocks());

  it('atomically caps connection tests at twenty per hour and releases slots when their window expires', async () => {
    const now = Date.now();
    for (let minute = 0; minute < 6; minute++) {
      for (let i = 0; i < 3; i++) expect(await reserveUsage(env.DB,
        reservation(`past-${minute}-${i}`, null, 0.0001, 'test'), now - (6 - minute) * 61000)).toBe(true);
    }
    const admitted = await Promise.all(Array.from({ length: 12 }, (_, i) => reserveUsage(env.DB,
      reservation(`current-${i}`, null, 0.0001, 'test'), now)));
    expect(admitted.filter(Boolean)).toHaveLength(2);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ai_usage WHERE purpose='test'`).first()).toEqual({ n: 20 });
    expect(await reserveUsage(env.DB, reservation('later', null, 0.0001, 'test'), now + 3600000)).toBe(true);
    expect((await getSettings(env.DB))?.ai_paused).toBe(0);
  });

  it('validates stored prices before admission and immediately before any provider call', async () => {
    const invalid = { ...BUILTIN_PRICES.google[DEFAULT_MODEL], input_per_mtok: 0, cached_input_per_mtok: 0 };
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => {
      const stmt = prepare(sql);
      if (sql.includes('FROM ai_model_prices')) {
        vi.spyOn(stmt, 'bind').mockReturnValue(stmt);
        vi.spyOn(stmt, 'first').mockResolvedValue(invalid);
      }
      return stmt;
    });
    expect(await modelPrice(env.DB, DEFAULT_MODEL)).toBeNull();
    const id = await item(), calls = vi.fn<Fetcher>();
    expect(await processItem(bindings, id, calls)).toBe('failed');
    await expect(gatewayCall(bindings, DEFAULT_MODEL, 'test-key', requestBody([{ role: 'user', content: 'hi' }], 256), invalid, calls)).rejects.toThrow('invalid_model_price');
    expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first()).toEqual({ n: 0 });
  });

  it.each(['low', 'medium'] as const)('sends configured thinkingLevel=%s and reserves matching maxOutputTokens', async level => {
    await configure(level);
    const id = await item();
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    const maxOut = maxOutputTokensFor(level);
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(JSON.parse(body.contents[0].parts[0].text).translate).toEqual([]);
      expect(body.generationConfig).toMatchObject({
        maxOutputTokens: maxOut,
        thinkingConfig: { thinkingLevel: level },
      });
      const input = estimateInputTokens(body);
      expect((await usageStatus(env.DB)).hour).toMatchObject({
        reservations: 1,
        estimated_cost: estimatedCost(input, maxOut, price),
      });
      return completion(undefined, { promptTokenCount: 2000, candidatesTokenCount: 300, thoughtsTokenCount: level === 'medium' ? 1200 : 0, cachedContentTokenCount: 500, totalTokenCount: level === 'medium' ? 3500 : 2300 });
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    const expectedOut = level === 'medium' ? 1500 : 300;
    const expectedCost = (1500 * 1.5 + 500 * 0.075 + expectedOut * 7.5) / 1e6;
    const hour = (await usageStatus(env.DB)).hour as { estimated_cost: number; cached_input_tokens: number; output_tokens: number };
    expect(hour.cached_input_tokens).toBe(500);
    expect(hour.output_tokens).toBe(expectedOut);
    expect(hour.estimated_cost).toBeCloseTo(expectedCost, 10);
  });

  it.each(['low', 'medium'] as const)('reserves the translation budget and saves translations at %s', async level => {
    await configure(level);
    const cap = level === 'low' ? 5048 : 7096;
    const id = await item();
    await env.DB.prepare("UPDATE items SET kind='x',quoted_content=? WHERE id=?")
      .bind(JSON.stringify([quote('1', 'First line\nSecond line'), quote('2', '日本語の原文')]), id).run();
    const translation = { id: '1', text: '一行目\n二行目' };
    const hook = '覚えておきたい点';
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.generationConfig.maxOutputTokens).toBe(cap);
      expect(JSON.parse(body.contents[0].parts[0].text).translate).toEqual([{ id: '1', text: 'First line\nSecond line' }]);
      expect(await env.DB.prepare("SELECT output_tokens,estimated_cost FROM ai_usage WHERE state='reserved'").first())
        .toEqual({ output_tokens: cap, estimated_cost: estimatedCost(estimateInputTokens(body), cap, BUILTIN_PRICES.google[DEFAULT_MODEL]) });
      return completion(JSON.stringify({ ...valid, hook, quote_translations: [translation] }));
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledOnce();
    expect(JSON.parse((await stored(id))!.detail_summary)).toEqual({
      points: valid.points, summary: valid.summary, hook, quote_translations: [translation],
    });
  });
  it.each([undefined, { id: '1', text: '日本語' }, [{ id: '1', text: 'English' }]])
  ('finishes a summary in one call when translations are missing or invalid (%j)', async quote_translations => {
    const id = await item();
    await env.DB.prepare("UPDATE items SET kind='x',quoted_content=? WHERE id=?")
      .bind(JSON.stringify([quote('1', 'English')]), id).run();
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.generationConfig.maxOutputTokens).toBe(5048);
      expect(body.generationConfig.responseJsonSchema.required).toContain('quote_translations');
      return completion(JSON.stringify({ ...valid, quote_translations }));
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledOnce();
    expect(await stored(id)).toMatchObject({ status: 'done', ai_call_count: 1, retry_count: 0, error: null });
    expect(JSON.parse((await stored(id))!.detail_summary)).toEqual({ points: valid.points, summary: valid.summary });
  });
  it('retains translations on the image-free retry after HTTP 400', async () => {
    const id = await item();
    await env.DB.prepare("UPDATE items SET kind='x',quoted_content=?,image_urls=? WHERE id=?")
      .bind(JSON.stringify([quote('1', 'English')]), JSON.stringify(['https://pbs.twimg.com/media/photo.jpg']), id).run();
    let images = 0, requests = 0;
    const calls = vi.fn<Fetcher>().mockImplementation(async (url, init) => {
      if (String(url).startsWith('https://pbs.twimg.com/')) {
        images++;
        return new Response(new Uint8Array([255, 216, 255]), { headers: { 'content-type': 'image/jpeg' } });
      }
      const body = JSON.parse(String(init?.body));
      const parts = body.contents[0].parts;
      expect(JSON.parse(parts[0].text).translate).toEqual([{ id: '1', text: 'English' }]);
      expect(body.generationConfig.maxOutputTokens).toBe(5048);
      expect(body.systemInstruction.parts[0].text.includes('添付画像')).toBe(requests === 0);
      expect(parts).toHaveLength(requests === 0 ? 2 : 1);
      if (++requests === 1) return new Response(null, { status: 400 });
      return completion(JSON.stringify({ ...valid, quote_translations: [{ id: '1', text: '英語' }] }));
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(images).toBe(1);
    expect(requests).toBe(2);
    expect(JSON.parse((await stored(id))!.detail_summary).quote_translations).toEqual([{ id: '1', text: '英語' }]);
  });

  it('keeps the addendum schema, input and 2,048-token budget separate from translations', async () => {
    const id = await item(), target = await item(undefined, 'web', 'done');
    const targetSummary = { points: valid.points, summary: valid.summary };
    const quotes = JSON.stringify([quote('1', 'English')]);
    await env.DB.batch([
      env.DB.prepare("UPDATE items SET kind='x',quote_target_id=?,quote_pending=1,quoted_content=? WHERE id=?").bind(target, quotes, id),
      env.DB.prepare('UPDATE items SET detail_summary=? WHERE id=?')
        .bind(JSON.stringify({ ...targetSummary, quote_translations: [{ id: '2', text: '対象に保存された訳' }] }), target),
    ]);
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.generationConfig.maxOutputTokens).toBe(2048);
      expect(body.generationConfig.responseJsonSchema).toEqual(ADDENDUM_SCHEMA);
      const message = JSON.parse(body.contents[0].parts[0].text);
      expect(message).not.toHaveProperty('translate');
      expect(message.quotes).toBe(quotes);
      expect(JSON.parse(message.target_summary)).toEqual(targetSummary);
      expect(await env.DB.prepare('SELECT output_tokens FROM ai_usage').first('output_tokens')).toBe(2048);
      return completion(JSON.stringify({ new_info: true, addendum: '新しい情報です。' }));
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledOnce();
  });
  it('atomically admits only affordable concurrent calls, including in-flight costs', async () => {
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=0.25').run();
    const ids = await Promise.all(Array.from({ length: 12 }, () => item()));
    const admitted = await Promise.all(ids.map((id, i) => reserveUsage(env.DB, reservation(`u${i}`, id))));
    expect(admitted.filter(Boolean)).toHaveLength(2);
    expect(await env.DB.prepare('SELECT SUM(estimated_cost) AS cost FROM ai_usage').first()).toEqual({ cost: 0.2 });
    expect((await getSettings(env.DB))?.ai_paused).toBe(1);
    expect((await usageStatus(env.DB)).hour).toMatchObject({ calls: 2, reservations: 2, estimated_cost: 0.2 });
  });

  it('enforces the 24-hour cap independently of the one-hour cap', async () => {
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=100,cost_limit_24h=0.05').run();
    expect(await reserveUsage(env.DB, reservation('u', await item()))).toBe(false);
    expect((await getSettings(env.DB))?.ai_pause_reason).toBe('cost_limit');
  });

  it('claims the same item only once across concurrent workers', async () => {
    const id = await item();
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion());
    await Promise.all(Array.from({ length: 5 }, () => processItem(bindings, id, calls)));
    expect(calls).toHaveBeenCalledTimes(1); expect((await stored(id))?.status).toBe('done');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first()).toEqual({ n: 1 });
  });

  it('settles known usage, retains estimates for missing usage, and releases unused reserved money', async () => {
    const first = await item(), second = await item();
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    expect(await reserveUsage(env.DB, reservation('u1', first))).toBe(true);
    expect(await reserveUsage(env.DB, reservation('u2', second))).toBe(true);
    await settleUsage(env.DB, 'u1', { input: 100, cached: 80, output: 10 }, price);
    await settleUsage(env.DB, 'u2', null, price);
    const rows = await env.DB.prepare('SELECT id,state,estimated_cost,cached_input_tokens FROM ai_usage ORDER BY id').all();
    expect(rows.results[0]).toMatchObject({ id: 'u1', state: 'settled', cached_input_tokens: 80 });
    expect(Number(rows.results[0].estimated_cost)).toBeCloseTo((20 * 1.5 + 80 * 0.075 + 10 * 7.5) / 1e6, 10);
    expect(rows.results[1]).toMatchObject({ id: 'u2', state: 'uncertain', estimated_cost: 0.1 });
  });

  it('does not admit calls under a stale configuration version', async () => {
    const id = await item(); await env.DB.prepare('UPDATE settings SET ai_config_version=1').run();
    expect(await reserveUsage(env.DB, reservation('u', id))).toBe(false);
    expect((await stored(id))?.status).toBe('pending');
  });

  it('halts immediately on unknown usageMetadata fields without further calls', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValue(completion('', {
      promptTokenCount: 100, candidatesTokenCount: 50, toolUsePromptTokenCount: 4000,
    }));
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await stored(id)).toMatchObject({ status: 'failed', error: 'usage_unrecognized', retry_count: 1 });
    expect(await processItem(bindings, await item(), calls)).toBe('deferred');
    expect(calls).toHaveBeenCalledOnce();
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect(await env.DB.prepare('SELECT unknown_usage_paths FROM ai_usage').first('unknown_usage_paths'))
      .toBe('["usageMetadata.toolUsePromptTokenCount"]');
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ service: 'google', model: DEFAULT_MODEL, http_status: 200, reason: 'usage_unrecognized' });
  });

  it.each([{ promptTokenCount: 50000, candidatesTokenCount: 50 }, { promptTokenCount: 100, candidatesTokenCount: 50000 }])
  ('caps settlement for known usage above the reservation (%j) and stops processing', async usageMetadata => {
    const id = await item(); let reservedCost = 0;
    const calls = vi.fn<Fetcher>().mockImplementation(async () => {
      const row = await env.DB.prepare('SELECT estimated_cost FROM ai_usage').first<{ estimated_cost: number }>();
      reservedCost = row!.estimated_cost;
      return completion(undefined, usageMetadata);
    });
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await stored(id)).toMatchObject({ status: 'failed', error: 'usage_unrecognized', detail_summary: null });
    expect(await env.DB.prepare('SELECT state,estimated_cost,error,input_tokens,output_tokens FROM ai_usage').first())
      .toEqual({
        state: 'uncertain', estimated_cost: reservedCost, error: 'usage_unrecognized',
        input_tokens: usageMetadata.promptTokenCount, output_tokens: usageMetadata.candidatesTokenCount,
      });
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
  });

  it('latches usage_unrecognized through in-flight success, 429 and cost stops, blocking further calls', async () => {
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    for (const id of ['unknown', 'success', '429-a', '429-b']) {
      expect(await reserveUsage(env.DB, reservation(id, await item()))).toBe(true);
    }
    await settleUsage(env.DB, 'unknown', { input: 2_000_000, cached: 0, output: 0 }, price);
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=0,cost_limit_24h=0').run();
    await settleUsage(env.DB, 'success', { input: 100, cached: 0, output: 50 }, price);
    for (const id of ['429-a', '429-b']) await settleUsage(env.DB, id, null, price, 'gateway_429');
    await settleUsage(env.DB, 'unknown', { input: 1, cached: 0, output: 1 }, price);
    expect(await env.DB.prepare(`SELECT estimated_cost,error FROM ai_usage WHERE id='unknown'`).first())
      .toEqual({ estimated_cost: 0.1, error: 'usage_unrecognized' });
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect(await reserveUsage(env.DB, reservation('later', await item()))).toBe(false);
  });

  it('uses JST days and counts an image-free continuation as one daily processing operation', async () => {
    const now = Date.parse('2026-10-26T14:59:59.999Z');
    await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
    const a = await item(), b = await item();
    expect(await reserveUsage(env.DB, reservation('first', a), now)).toBe(true);
    expect(await reserveUsage(env.DB, { ...reservation('retry-no-img', a), operationId: 'first', continuation: true }, now)).toBe(true);
    expect(await reserveUsage(env.DB, reservation('denied', b), now)).toBe(false);
    expect((await usageStatus(env.DB, now)).today).toBe(1);
    expect((await usageStatus(env.DB, now)).daily_limit_reached).toBe(true);
    expect(await reserveUsage(env.DB, reservation('next-day', b), now + 1)).toBe(true);
  });

  it('requires a new daily slot for a repair after midnight JST', async () => {
    const now = Date.parse('2026-10-26T14:59:59.999Z');
    await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
    const id = await item();
    expect(await reserveUsage(env.DB, reservation('first', id), now)).toBe(true);
    expect(await reserveUsage(env.DB, reservation('next', await item()), now + 1)).toBe(true);
    expect(await reserveUsage(env.DB, { ...reservation('repair', id), operationId: 'first', continuation: true }, now + 1)).toBe(false);
  });

  it('applies the daily limit atomically under concurrency', async () => {
    await env.DB.prepare('UPDATE settings SET daily_limit=2').run();
    const ids = await Promise.all(Array.from({ length: 8 }, () => item()));
    expect((await Promise.all(ids.map((id, i) => reserveUsage(env.DB, reservation(`u${i}`, id, 0.0001))))).filter(Boolean)).toHaveLength(2);
    expect((await getSettings(env.DB))?.ai_paused).toBe(0);
  });

  it('counts legacy usage toward daily and rolling limits for every source', async () => {
    const id = await item(undefined, 'karakeep');
    await env.DB.prepare(`INSERT INTO ai_usage(id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,operation_id,purpose,state,exempt_limits)
      VALUES('old','google',?,100,100,0.1,?,'old','summary','settled',1)`).bind(DEFAULT_MODEL, Date.now()).run();
    await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
    expect(await usageStatus(env.DB)).toMatchObject({ today: 1, today_limited: 1, daily_limit_reached: true, hour: { estimated_cost: 0.1 } });
    expect(await reserveUsage(env.DB, reservation('daily', id))).toBe(false);
    await env.DB.prepare('UPDATE settings SET daily_limit=2,cost_limit_1h=0.15').run();
    expect(await reserveUsage(env.DB, reservation('hour', id))).toBe(false);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'cost_limit' });
    expect(await reserveUsage(env.DB, reservation('paused', id, 0.01))).toBe(false);
  });

  it('records unknown model prices instead of calling the provider', async () => {
    await env.DB.prepare(`UPDATE settings SET ai_model='unknown'`).run();
    const id = await item(), calls = vi.fn<Fetcher>();
    await processItem(bindings, id, calls);
    expect(calls).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({ error: 'unknown_model_price', status: 'failed', ai_retryable: 0, retry_count: 0 });
    expect(await modelPrice(env.DB, 'constructor')).toBeNull();
  });

  it('waits for actual body content and never summarizes a URL/title alone', async () => {
    const id = await item(); await env.DB.prepare(`UPDATE items SET fetch_status='failed',content_text=NULL WHERE id=?`).bind(id).run();
    const calls = vi.fn<Fetcher>(); await processItem(bindings, id, calls);
    expect(calls).not.toHaveBeenCalled(); expect(await stored(id)).toMatchObject({ status: 'pending', error: 'content_unavailable', retry_count: 0 });
  });

  it('persists summaries/tags and replaces only AI list assignments, preserving manual membership', async () => {
    const id = await item();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO tags(id,name) VALUES('existing','技術')`),
      env.DB.prepare(`INSERT INTO lists(id,name,description,created_at) VALUES('user','手動','利用者が指定',0),('old','古い','古い分類',0),('new','開発','技術記事',0)`),
      env.DB.prepare(`INSERT INTO list_items VALUES('user',?,'user',0),('old',?,'ai',0)`).bind(id, id),
    ]);
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion(JSON.stringify({ ...valid, tags: ['技術', '新規A', '新規B'], list_ids: ['new', 'user'] })));
    await processItem(bindings, id, calls);
    expect(await stored(id)).toMatchObject({ status: 'done', retry_count: 0, ai_claim_id: null });
    expect(JSON.parse((await stored(id))!.detail_summary)).toEqual({ points: valid.points, summary: valid.summary });
    expect((await env.DB.prepare('SELECT name FROM tags ORDER BY name').all()).results).toHaveLength(2);
    expect((await env.DB.prepare('SELECT list_id,added_by FROM list_items ORDER BY list_id').all()).results)
      .toEqual([{ list_id: 'new', added_by: 'ai' }, { list_id: 'user', added_by: 'user' }]);
    const [url, init] = calls.mock.calls[0];
    expect(String(url)).toContain('/test-account/test-gateway/google-ai-studio/v1beta/models/gemini-helium:generateContent');
    expect(init?.headers).toMatchObject({
      'x-goog-api-key': 'test-provider-key',
      'cf-aig-authorization': 'Bearer test-gateway-token',
      'cf-aig-skip-cache': 'true',
      'cf-aig-collect-log-payload': 'false',
      'cf-aig-max-attempts': '1',
      'cf-aig-no-wholesale': 'true',
    });
    expect(JSON.parse((init!.headers as Record<string, string>)['cf-aig-custom-cost'])).toMatchObject({ per_cache_read_token: 0.075 / 1e6 });
  });

  it('does not persist a late response after its item claim was superseded', async () => {
    const id = await item(); await reserveUsage(env.DB, reservation('first', id));
    await env.DB.prepare(`UPDATE items SET ai_claim_id='replacement' WHERE id=?`).bind(id).run();
    await saveSummary(env.DB, id, 'first', { ...valid, quote_translations: [] });
    expect((await stored(id))?.status).toBe('processing');
    expect((await env.DB.prepare('SELECT * FROM tags').all()).results).toEqual([]);
  });

  it('stops after three failed processing operations and rejects truncated MAX_TOKENS completions', async () => {
    const id = await item(), calls = vi.fn<Fetcher>().mockImplementation(async () => completion(JSON.stringify(valid), undefined, 'MAX_TOKENS'));
    for (let i = 0; i < 5; i++) await processItem(bindings, id, calls);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(await stored(id)).toMatchObject({ status: 'failed', retry_count: 3, error: 'invalid_ai_output' });
  });

  it('retains the reservation when the provider response stream times out', async () => {
    const id = await item(), timeout = AbortSignal.timeout.bind(AbortSignal), cancel = vi.fn();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(15));
    const calls = vi.fn<Fetcher>().mockImplementation(async () => new Response(new ReadableStream({ cancel }), { headers: { 'Content-Type': 'application/json' } }));
    await processItem(bindings, id, calls);
    expect(cancel).toHaveBeenCalled(); expect(await stored(id)).toMatchObject({ status: 'failed', retry_count: 1 });
    const usage = await env.DB.prepare('SELECT state,estimated_cost FROM ai_usage').first<{ state: string; estimated_cost: number }>();
    expect(usage?.state).toBe('uncertain'); expect(usage?.estimated_cost).toBeGreaterThan(0);
  });

  it('keeps old AI tags on failed resummary and replaces them on success', async () => {
    const id = await item(undefined, 'web');
    await env.DB.batch([
      env.DB.prepare('UPDATE items SET tags_manual=0,processed_at=1 WHERE id=?').bind(id),
      env.DB.prepare("INSERT INTO tags(id,name) VALUES('old','Old tag')"),
      env.DB.prepare("INSERT INTO item_tags VALUES(?,'old')").bind(id),
    ]);
    const tags = async () => (await env.DB.prepare(
      'SELECT name FROM tags JOIN item_tags ON tags.id=item_tags.tag_id WHERE item_id=?',
    ).bind(id).all()).results;
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(completion());
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await tags()).toEqual([{ name: 'Old tag' }]);
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(await tags()).toEqual([{ name: '技術' }]);
  });

  it('keeps manually corrected tags authoritative before and after the first successful summary', async () => {
    const id = await item();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO tags(id,name) VALUES('manual','Manual fixture tag')`),
      env.DB.prepare(`INSERT INTO item_tags VALUES(?,'manual')`).bind(id),
    ]);
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockImplementation(async () => completion());
    expect(await processItem(bindings, id, calls)).toBe('retry');
    await env.DB.prepare('UPDATE items SET tags_manual=1 WHERE id=?').bind(id).run();
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect((await env.DB.prepare('SELECT tag_id FROM item_tags WHERE item_id=?').bind(id).all()).results).toEqual([{ tag_id: 'manual' }]);
    await env.DB.prepare(`UPDATE items SET status='pending' WHERE id=?`).bind(id).run();
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect((await env.DB.prepare('SELECT tag_id FROM item_tags WHERE item_id=?').bind(id).all()).results).toEqual([{ tag_id: 'manual' }]);
  });

  it('does not retry a 429 immediately and pauses after two consecutive 429 calls', async () => {
    const a = await item(), b = await item(), calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('do not save this secret upstream error', { status: 429 }));
    await processItem(bindings, a, calls); expect((await getSettings(env.DB))?.ai_paused).toBe(0);
    await processItem(bindings, b, calls); expect(calls).toHaveBeenCalledTimes(2);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'gateway_429', ai_429_streak: 2 });
    expect((await stored(a))?.error).toBe('gateway_429');
    expect((await env.DB.prepare('SELECT state FROM ai_usage').all()).results).toEqual([{ state: 'uncertain' }, { state: 'uncertain' }]);
  });

  it('treats Google RESOURCE_EXHAUSTED body as gateway_429', async () => {
    const a = await item(), b = await item();
    const calls = vi.fn<Fetcher>().mockImplementation(async () => Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, { status: 503 }));
    await processItem(bindings, a, calls);
    await processItem(bindings, b, calls);
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'gateway_429', ai_429_streak: 2 });
  });

  it('latches gateway_429 through an in-flight normal success and cost settlement, blocking further calls', async () => {
    const normal = await item();
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    let finish!: () => void, started!: () => void;
    const barrier = new Promise<void>(resolve => { finish = resolve; });
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    const calls = vi.fn<Fetcher>().mockImplementation(async () => { started(); await barrier; return completion(); });
    const processing = processItem(bindings, normal, calls);
    await inFlight;
    for (let i = 0; i < 2; i++) {
      expect(await reserveUsage(env.DB, reservation(`429-${i}`, await item()))).toBe(true);
    }
    await env.DB.prepare(`UPDATE settings SET cost_limit_1h=0,ai_paused=1,ai_pause_reason='cost_limit'`).run();
    for (let i = 0; i < 2; i++) {
      await settleUsage(env.DB, `429-${i}`, null, price, 'gateway_429');
    }
    expect((await getSettings(env.DB))?.ai_pause_reason).toBe('gateway_429');
    finish(); await processing;
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'gateway_429', ai_429_streak: 2 });
    expect(await reserveUsage(env.DB, reservation('later', await item()))).toBe(false);
  });

  it('reclaims only stale processing, retains unknown reservation costs and honors the retry ceiling', async () => {
    const id = await item(); await reserveUsage(env.DB, reservation('stale', id));
    await recoverProcessing(env.DB); expect((await stored(id))?.status).toBe('processing');
    await env.DB.prepare(`UPDATE items SET ai_started_at=?,retry_count=2 WHERE id=?`).bind(Date.now() - AI_LEASE_MS - 1, id).run();
    await recoverProcessing(env.DB);
    expect(await stored(id)).toMatchObject({ status: 'failed', retry_count: 3, error: 'processing_interrupted', ai_claim_id: null });
    expect(await env.DB.prepare(`SELECT state,estimated_cost FROM ai_usage WHERE id='stale'`).first()).toEqual({ state: 'uncertain', estimated_cost: 0.1 });
    const calls = vi.fn<Fetcher>(); await processItem(bindings, id, calls); expect(calls).not.toHaveBeenCalled();
  });

  it('stays below 50 subrequests even counting every prepared SQL separately', async () => {
    const id = await item(); let statements = 0;
    const counted = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'prepare') return (sql: string) => { statements++; return target.prepare(sql); };
        if (property === 'batch') return (queries: D1PreparedStatement[]) => target.batch(queries);
        return Reflect.get(target, property);
      },
    });
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(completion());
    await processItem({ ...bindings, DB: counted }, id, calls);
    expect(calls).toHaveBeenCalledTimes(1); expect(statements + calls.mock.calls.length).toBeLessThan(50);
  });

  it('truncates combined X body/quote inputs and includes author/site metadata', async () => {
    const id = await item(), row = (await stored(id))!;
    const messages = summaryMessages({ ...row, author: '投稿者', content_text: 'あ'.repeat(11000), quoted_content: 'い'.repeat(11000) }, [], []);
    const content = JSON.parse(messages[1].content);
    expect(content.body.length + content.quotes.length).toBe(12000); expect(content.author).toBe('投稿者');
    expect(content.translate).toEqual([]);
  });
  it.each(['한', '\u0001'])('admits maximum-size X inputs with five full translations (%j)', async character => {
    const id = await item();
    const translations = Array.from({ length: 5 }, (_, i) => ({ id: String(i + 2), text: character.repeat(1000) }));
    const quotes = [quote('1', 'あ'.repeat(MAX_TEXT_LENGTH - 5000)), ...translations.map(({ id, text }) => quote(id, text))];
    const pages = Array.from({ length: 2 }, (_, i) => ({
      url: `https://example.com/linked/${i}`, title: '題'.repeat(500), site: '漢'.repeat(300), description: '説'.repeat(1000), text: 'い'.repeat(8000),
    }));
    await env.DB.prepare("UPDATE items SET kind='x',content_text=?,quoted_content=?,linked_content=?,source_title=?,author=?,site_name='X' WHERE id=?")
      .bind('う'.repeat(MAX_TEXT_LENGTH), JSON.stringify(quotes), JSON.stringify(pages), '題'.repeat(500), '漢'.repeat(300), id).run();
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const content = JSON.parse(body.contents[0].parts[0].text);
      expect(content.translate).toEqual(translations);
      expect(content.body.length).toBeGreaterThan(0);
      expect(content.linked_pages.length).toBeGreaterThan(0);
      expect(estimateInputTokens(body)).toBeLessThanOrEqual(70_000);
      return completion();
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledOnce();
  });
});
