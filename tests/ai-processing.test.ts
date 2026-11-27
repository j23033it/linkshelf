import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../src/server/crypto';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { MAX_TEXT_LENGTH } from '../src/server/content/types';
import { AI_LEASE_MS, processItem, recoverProcessing, saveSummary, summaryMessages, type AiItem } from '../src/server/ai/process';
import { getSettings, modelPrice, reserveUsage, settleUsage, usageStatus, type Reservation } from '../src/server/ai/store';
import { ADDENDUM_SCHEMA, BUILTIN_PRICES, estimatedCost, type Provider } from '../src/server/ai/model';
import { estimateInputTokens, gatewayCall } from '../src/server/ai/gateway';
import { dedupeKey } from '../src/shared/url';
import { mockQueue } from './queue-mock';

const jobs = mockQueue();
const secret = btoa('a'.repeat(32)); // Test-only encryption key.
const bindings: Bindings = { ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173', SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'test-gateway-token', CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway' };
const valid = { title: '記事の内容を表す日本語タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'],
  summary: 'これは日本語の記事の要約本文です。', tags: ['技術'], list_ids: [] as string[] };
const quote = (post_id: string, text: string) => ({ post_id, text, url: 'https://x.com/a/status/' + post_id, author: { name: 'A', screen_name: 'a' } });
const completion = (content = JSON.stringify(valid), usage: unknown = { prompt_tokens: 100, completion_tokens: 50 }, finish = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason: finish }], usage });
const stored = (id: string) => env.DB.prepare('SELECT * FROM items WHERE id=?').bind(id).first<AiItem & { error: string; detail_summary: string }>();
async function configure(provider: Provider = 'openai') {
  await env.DB.prepare(`UPDATE settings SET ai_provider=?,ai_model=?,ai_api_key_encrypted=? WHERE id=1`)
    .bind(provider, provider === 'openai' ? 'gpt-6-luna' : provider === 'google' ? 'gemini-2.5-flash-lite' : 'deepseek-flash', await encrypt('test-provider-key', secret)).run();
}
async function item(id = crypto.randomUUID(), source = 'web', status = 'pending') {
  const url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,created_at,dedupe_key)
    VALUES(?,?,?,'web',?,'ページの本文です。','done',?,?,?)`).bind(id, url, url, source, status, Date.now(), dedupeKey(url)).run();
  return id;
}
const reservation = (id: string, itemId: string | null, cost = 0.1, purpose: 'summary' | 'test' = 'summary'): Reservation => ({
  id, itemId, operationId: id, provider: 'openai', model: 'gpt-6-luna', input: 1000, output: 1800, cost, version: 0, purpose,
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
    const invalid = { ...BUILTIN_PRICES.openai['gpt-6-luna'], input_per_mtok: 0, cached_input_per_mtok: 0 };
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => {
      const stmt = prepare(sql);
      if (sql.includes('FROM ai_model_prices')) {
        vi.spyOn(stmt, 'bind').mockReturnValue(stmt);
        vi.spyOn(stmt, 'first').mockResolvedValue(invalid);
      }
      return stmt;
    });
    // Simulate an invalid price persisted by an older schema, without disabling
    // the production CHECK constraints in this database.
    expect(await modelPrice(env.DB, 'openai', 'gpt-6-luna')).toBeNull();
    const id = await item(), calls = vi.fn<Fetcher>();
    expect(await processItem(bindings, id, calls)).toBe('failed');
    await expect(gatewayCall(bindings, 'openai', 'test-key', {}, invalid, calls)).rejects.toThrow('invalid_model_price');
    expect(calls).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first()).toEqual({ n: 0 });
  });
  it('reserves summary input at the cache write rate before fetching and settles its write usage', async () => {
    const id = await item();
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_completion_tokens).toBe(1800);
      expect(JSON.parse(body.messages[1].content).translate).toEqual([]);
      const input = estimateInputTokens(body);
      expect(await env.DB.prepare('SELECT output_tokens FROM ai_usage').first('output_tokens')).toBe(1800);
      expect((await usageStatus(env.DB)).hour).toMatchObject({ reservations: 1,
        estimated_cost: estimatedCost(input, 1800, BUILTIN_PRICES.openai['gpt-6-luna']) });
      return completion(undefined, { prompt_tokens: 4000, completion_tokens: 100,
        prompt_tokens_details: { cache_write_tokens: 4000 } });
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect((await usageStatus(env.DB)).hour).toMatchObject({ estimated_cost: 0.00055, cache_write_tokens: 4000 });
  });
  it('sends and reserves 4,800 output tokens for a summary with translations, then saves them', async () => {
    const id = await item();
    await env.DB.prepare("UPDATE items SET kind='x',quoted_content=? WHERE id=?")
      .bind(JSON.stringify([quote('1', 'First line\nSecond line'), quote('2', '日本語の原文')]), id).run();
    const translation = { id: '1', text: '一行目\n二行目' };
    const hook = '覚えておきたい点';
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_completion_tokens).toBe(4800);
      expect(JSON.parse(body.messages[1].content).translate).toEqual([{ id: '1', text: 'First line\nSecond line' }]);
      expect(await env.DB.prepare("SELECT output_tokens,estimated_cost FROM ai_usage WHERE state='reserved'").first())
        .toEqual({ output_tokens: 4800, estimated_cost: estimatedCost(estimateInputTokens(body), 4800, BUILTIN_PRICES.openai['gpt-6-luna']) });
      return completion(JSON.stringify({ ...valid, hook, quote_translations: [translation] }));
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledOnce();
    expect(JSON.parse((await stored(id))!.detail_summary)).toEqual({
      points: valid.points, summary: valid.summary, hook, quote_translations: [translation],
    });
  });
  it.each([undefined, { id: '1', text: '日本語' }, [{ id: '1', text: 'English' }]])
  ('finishes a DeepSeek summary in one call when translations are missing or invalid (%j)', async quote_translations => {
    await configure('deepseek');
    const id = await item();
    await env.DB.prepare("UPDATE items SET kind='x',quoted_content=? WHERE id=?")
      .bind(JSON.stringify([quote('1', 'English')]), id).run();
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_tokens).toBe(4800);
      expect(body.response_format).toEqual({ type: 'json_object' });
      return completion(JSON.stringify({ ...valid, quote_translations }));
    });
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect(calls).toHaveBeenCalledOnce();
    expect(await stored(id)).toMatchObject({ status: 'done', ai_call_count: 1, retry_count: 0, error: null });
    expect(JSON.parse((await stored(id))!.detail_summary)).toEqual({ points: valid.points, summary: valid.summary });
  });
  it('keeps the addendum schema, input and 1,800-token budget separate from translations', async () => {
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
      expect(body.max_completion_tokens).toBe(1800);
      expect(body.response_format.json_schema.schema).toEqual(ADDENDUM_SCHEMA);
      const message = JSON.parse(body.messages[1].content);
      expect(message).not.toHaveProperty('translate');
      expect(message.quotes).toBe(quotes);
      expect(JSON.parse(message.target_summary)).toEqual(targetSummary);
      expect(await env.DB.prepare('SELECT output_tokens FROM ai_usage').first('output_tokens')).toBe(1800);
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
    expect(await reserveUsage(env.DB, reservation('u1', first))).toBe(true);
    expect(await reserveUsage(env.DB, reservation('u2', second))).toBe(true);
    await settleUsage(env.DB, 'u1', { input: 100, cached: 80, output: 10 }, BUILTIN_PRICES.openai['gpt-6-luna']);
    await settleUsage(env.DB, 'u2', null, BUILTIN_PRICES.openai['gpt-6-luna']);
    const rows = await env.DB.prepare('SELECT id,state,estimated_cost,cached_input_tokens FROM ai_usage ORDER BY id').all();
    expect(rows.results[0]).toMatchObject({ id: 'u1', state: 'settled', cached_input_tokens: 80 });
    expect(Number(rows.results[0].estimated_cost)).toBeCloseTo(0.0000078, 10);
    expect(rows.results[1]).toMatchObject({ id: 'u2', state: 'uncertain', estimated_cost: 0.1 });
  });
  it('does not admit calls under a stale configuration version', async () => {
    const id = await item(); await env.DB.prepare('UPDATE settings SET ai_config_version=1').run();
    expect(await reserveUsage(env.DB, reservation('u', id))).toBe(false);
    expect((await stored(id))?.status).toBe('pending');
  });
  it('retains the $0.0014 reservation and pauses for the unknown 4000-token reproduction', async () => {
    const price = BUILTIN_PRICES.openai['gpt-6-luna'];
    const cost = estimatedCost(4000, 1800, price);
    expect(cost).toBeCloseTo(0.0014, 10);
    expect(await reserveUsage(env.DB, { ...reservation('unknown', await item(), cost), input: 4000 })).toBe(true);
    const calls = vi.fn<Fetcher>().mockResolvedValue(completion(undefined, { prompt_tokens: 4000, completion_tokens: 1800,
      prompt_tokens_details: { new_tokens: 4000 } }));
    await expect(gatewayCall(bindings, 'openai', 'test-key', {}, price, calls)).rejects.toThrow('usage_unrecognized');
    expect(await settleUsage(env.DB, 'unknown', null, price, 'usage_unrecognized')).toBe('usage_unrecognized');
    expect(await env.DB.prepare(`SELECT state,estimated_cost,error FROM ai_usage WHERE id='unknown'`).first())
      .toEqual({ state: 'uncertain', estimated_cost: cost, error: 'usage_unrecognized' });
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
  });
  it.each(['openai', 'google', 'deepseek'] as const)('halts %s after unknown usage without a repair or another call', async provider => {
    await configure(provider);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const id = await item(), calls = vi.fn<Fetcher>().mockResolvedValue(completion('', {
      prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { new_tokens: 4000 },
    }));
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await stored(id)).toMatchObject({ status: 'failed', error: 'usage_unrecognized', retry_count: 1 });
    expect(await processItem(bindings, await item(undefined, 'karakeep'), calls)).toBe('deferred');
    expect(calls).toHaveBeenCalledOnce();
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect(await env.DB.prepare('SELECT unknown_usage_paths FROM ai_usage').first('unknown_usage_paths'))
      .toBe('["usage.prompt_tokens_details.new_tokens"]');
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ service: provider, http_status: 200, reason: 'usage_unrecognized' });
  });
  it.each([{ prompt_tokens: 20000, completion_tokens: 50 }, { prompt_tokens: 100, completion_tokens: 18000 }])
  ('caps settlement for known usage above the reservation (%j) and stops processing', async usage => {
    const id = await item(); let reservedCost = 0;
    const calls = vi.fn<Fetcher>().mockImplementation(async () => {
      const row = await env.DB.prepare('SELECT estimated_cost FROM ai_usage').first<{ estimated_cost: number }>();
      reservedCost = row!.estimated_cost;
      return completion(undefined, usage);
    });
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await stored(id)).toMatchObject({ status: 'failed', error: 'usage_unrecognized', detail_summary: null });
    expect(await env.DB.prepare('SELECT state,estimated_cost,error,input_tokens,output_tokens FROM ai_usage').first())
      .toEqual({ state: 'uncertain', estimated_cost: reservedCost, error: 'usage_unrecognized',
        input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens });
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
  });
  it('latches usage_unrecognized through in-flight success, 429 and cost stops, blocking imports', async () => {
    const price = BUILTIN_PRICES.openai['gpt-6-luna'];
    for (const id of ['unknown', 'success', '429-a', '429-b']) {
      expect(await reserveUsage(env.DB, reservation(id, await item()))).toBe(true);
    }
    await settleUsage(env.DB, 'unknown', { input: 2_000_000, cached: 0, output: 0 }, price);
    await env.DB.prepare('UPDATE settings SET cost_limit_1h=0,cost_limit_24h=0').run();
    await settleUsage(env.DB, 'success', { input: 100, cached: 0, output: 50 }, price);
    for (const id of ['429-a', '429-b']) await settleUsage(env.DB, id, null, price, 'gateway_429');
    // Duplicate/late settlement cannot reduce the retained reservation either.
    await settleUsage(env.DB, 'unknown', { input: 1, cached: 0, output: 1 }, price);
    expect(await env.DB.prepare(`SELECT estimated_cost,error FROM ai_usage WHERE id='unknown'`).first())
      .toEqual({ estimated_cost: 0.1, error: 'usage_unrecognized' });
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'usage_unrecognized' });
    expect(await reserveUsage(env.DB, reservation('later-import', await item(undefined, 'karakeep')))).toBe(false);
  });
  it('uses JST days and counts a DeepSeek repair as one daily processing operation', async () => {
    const now = Date.parse('2026-10-26T14:59:59.999Z');
    await env.DB.prepare('UPDATE settings SET daily_limit=1').run();
    const a = await item(), b = await item();
    expect(await reserveUsage(env.DB, reservation('first', a), now)).toBe(true);
    expect(await reserveUsage(env.DB, { ...reservation('repair', a), operationId: 'first', continuation: true }, now)).toBe(true);
    expect(await reserveUsage(env.DB, reservation('denied', b), now)).toBe(false);
    expect((await usageStatus(env.DB, now)).today).toBe(1);
    expect((await usageStatus(env.DB, now)).daily_limit_reached).toBe(true);
    expect(await reserveUsage(env.DB, reservation('next-day', b), now + 1)).toBe(true);
  });
  it('applies the daily limit atomically under concurrency', async () => {
    await env.DB.prepare('UPDATE settings SET daily_limit=2').run();
    const ids = await Promise.all(Array.from({ length: 8 }, () => item()));
    expect((await Promise.all(ids.map((id, i) => reserveUsage(env.DB, reservation(`u${i}`, id, 0.0001))))).filter(Boolean)).toHaveLength(2);
    expect((await getSettings(env.DB))?.ai_paused).toBe(0);
  });
  it('exempts only the imported item’s first operation, including its DeepSeek repair', async () => {
    await env.DB.prepare(`UPDATE settings SET daily_limit=0,cost_limit_1h=0,cost_limit_24h=0,ai_paused=1,ai_pause_reason='cost_limit'`).run();
    const id = await item(undefined, 'karakeep');
    expect(await reserveUsage(env.DB, reservation('first', id))).toBe(true);
    expect(await reserveUsage(env.DB, { ...reservation('repair', id), operationId: 'first', continuation: true })).toBe(true);
    expect((await usageStatus(env.DB)).today_limited).toBe(0);
    await env.DB.prepare(`UPDATE items SET status='pending',ai_claim_id=NULL WHERE id=?`).bind(id).run();
    expect(await reserveUsage(env.DB, reservation('second', id))).toBe(false);
    expect(await reserveUsage(env.DB, reservation('test', null, 0.001, 'test'))).toBe(false);
  });
  it('records unknown model prices instead of calling the provider', async () => {
    await env.DB.prepare(`UPDATE settings SET ai_model='unknown'`).run();
    const id = await item(), calls = vi.fn<Fetcher>();
    await processItem(bindings, id, calls);
    expect(calls).not.toHaveBeenCalled(); expect(await stored(id)).toMatchObject({ error: 'unknown_model_price', status: 'failed', ai_retryable: 0, retry_count: 0 });
    expect(await modelPrice(env.DB, 'openai', 'constructor')).toBeNull();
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
    const [url, init] = calls.mock.calls[0]; expect(String(url)).toContain('/test-account/test-gateway/openai/chat/completions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-provider-key', 'cf-aig-authorization': 'Bearer test-gateway-token',
      'cf-aig-skip-cache': 'true', 'cf-aig-collect-log-payload': 'false', 'cf-aig-max-attempts': '1', 'cf-aig-no-wholesale': 'true' });
    expect(JSON.parse((init!.headers as Record<string, string>)['cf-aig-custom-cost'])).toMatchObject({ per_cache_read_token: 0.01 / 1e6 });
  });
  it('does not persist a late response after its item claim was superseded', async () => {
    const id = await item(); await reserveUsage(env.DB, reservation('first', id));
    await env.DB.prepare(`UPDATE items SET ai_claim_id='replacement' WHERE id=?`).bind(id).run();
    await saveSummary(env.DB, id, 'first', { ...valid, quote_translations: [] });
    expect((await stored(id))?.status).toBe('processing');
    expect((await env.DB.prepare('SELECT * FROM tags').all()).results).toEqual([]);
  });
  it('repairs DeepSeek invalid output exactly once and records both charges', async () => {
    await configure('deepseek'); const id = await item();
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(completion(''))
      .mockResolvedValueOnce(completion(JSON.stringify(valid), { prompt_tokens: 100, completion_tokens: 50, prompt_cache_hit_tokens: 30, prompt_cache_miss_tokens: 70 }));
    await processItem(bindings, id, calls);
    expect(calls).toHaveBeenCalledTimes(2); expect((await stored(id))?.status).toBe('done');
    expect((await usageStatus(env.DB)).hour).toMatchObject({ calls: 2 }); expect((await usageStatus(env.DB)).today).toBe(1);
    expect(String(calls.mock.calls[0][1]?.body)).toContain('JSON');
  });
  it('stops a DeepSeek repair when its additional reservation would exceed the limit', async () => {
    await configure('deepseek'); const id = await item();
    const calls = vi.fn<Fetcher>().mockImplementation(async () => {
      await env.DB.prepare('UPDATE settings SET cost_limit_1h=0').run(); return completion('');
    });
    await processItem(bindings, id, calls);
    expect(calls).toHaveBeenCalledTimes(1); expect((await stored(id))?.status).toBe('failed'); expect((await getSettings(env.DB))?.ai_paused).toBe(1);
  });
  it('stops after three failed processing operations, with no hidden retry for OpenAI', async () => {
    const id = await item(), calls = vi.fn<Fetcher>().mockImplementation(async () => completion('bad'));
    for (let i = 0; i < 5; i++) await processItem(bindings, id, calls);
    expect(calls).toHaveBeenCalledTimes(3); expect(await stored(id)).toMatchObject({ status: 'failed', retry_count: 3, error: 'invalid_ai_output' });
  });
  it('fails a DeepSeek operation after its one repair and rejects truncated completions', async () => {
    await configure('deepseek'); const id = await item();
    const calls = vi.fn<Fetcher>().mockImplementation(async () => completion(JSON.stringify(valid), undefined, 'length'));
    await processItem(bindings, id, calls);
    expect(calls).toHaveBeenCalledTimes(2); expect(await stored(id)).toMatchObject({ status: 'failed', retry_count: 1 });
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
  it('preserves imported tags through a failed first operation and a paid automatic retry, then replaces them on resummary', async () => {
    const id = await item(undefined, 'karakeep');
    await env.DB.batch([env.DB.prepare(`INSERT INTO tags(id,name) VALUES('migrated','移行タグ')`),
      env.DB.prepare(`INSERT INTO item_tags VALUES(?,'migrated')`).bind(id)]);
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockImplementation(async () => completion());
    expect(await processItem(bindings, id, calls)).toBe('retry');
    expect(await stored(id)).toMatchObject({ ai_runs: 1, processed_at: null });
    expect((await env.DB.prepare('SELECT * FROM item_tags').all()).results).toHaveLength(1);
    expect(await processItem(bindings, id, calls)).toBe('done');
    expect((await env.DB.prepare('SELECT exempt_limits FROM ai_usage ORDER BY rowid').all()).results)
      .toEqual([{ exempt_limits: 1 }, { exempt_limits: 0 }]);
    expect((await env.DB.prepare('SELECT * FROM item_tags').all()).results).toHaveLength(2);
    await env.DB.prepare(`UPDATE items SET status='pending' WHERE id=?`).bind(id).run(); await processItem(bindings, id, calls);
    expect((await env.DB.prepare('SELECT * FROM item_tags').all()).results).toHaveLength(1);
  });
  it('keeps manually corrected imported tags authoritative before and after the first successful summary', async () => {
    const id = await item(undefined, 'karakeep');
    await env.DB.batch([env.DB.prepare(`INSERT INTO tags(id,name) VALUES('manual','Manual fixture tag')`),
      env.DB.prepare(`INSERT INTO item_tags VALUES(?,'manual')`).bind(id)]);
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockImplementation(async () => completion());
    expect(await processItem(bindings, id, calls)).toBe('retry');
    // A manual edit between the failed attempt and retry wins over AI tags.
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
  it('latches gateway_429 through an in-flight normal success and cost settlement, blocking further imports', async () => {
    const normal = await item(), imported = await item(undefined, 'karakeep');
    const price = BUILTIN_PRICES.openai['gpt-6-luna'];
    let finish!: () => void, started!: () => void;
    const barrier = new Promise<void>(resolve => { finish = resolve; });
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    const calls = vi.fn<Fetcher>().mockImplementation(async () => { started(); await barrier; return completion(); });
    const processing = processItem(bindings, normal, calls);
    await inFlight;
    // Migration operations can still run under a normal cost stop.
    await env.DB.prepare(`UPDATE settings SET cost_limit_1h=0,ai_paused=1,ai_pause_reason='cost_limit'`).run();
    for (let i = 0; i < 2; i++) {
      const id = i ? await item(undefined, 'karakeep') : imported;
      expect(await reserveUsage(env.DB, reservation(`429-${i}`, id))).toBe(true);
      await settleUsage(env.DB, `429-${i}`, null, price, 'gateway_429');
    }
    expect((await getSettings(env.DB))?.ai_pause_reason).toBe('gateway_429');
    finish(); await processing;
    expect(await getSettings(env.DB)).toMatchObject({ ai_paused: 1, ai_pause_reason: 'gateway_429', ai_429_streak: 2 });
    expect(await reserveUsage(env.DB, reservation('later-import', await item(undefined, 'karakeep')))).toBe(false);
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
  it('stays below 50 subrequests even counting every prepared SQL separately and a DeepSeek repair', async () => {
    await configure('deepseek'); const id = await item(); let statements = 0;
    const counted = new Proxy(env.DB, { get(target, property) {
      if (property === 'prepare') return (sql: string) => { statements++; return target.prepare(sql); };
      if (property === 'batch') return (queries: D1PreparedStatement[]) => target.batch(queries);
      return Reflect.get(target, property);
    } });
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(completion('')).mockResolvedValueOnce(completion());
    await processItem({ ...bindings, DB: counted }, id, calls);
    expect(calls).toHaveBeenCalledTimes(2); expect(statements + calls.mock.calls.length).toBeLessThan(50);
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
      const content = JSON.parse(body.messages[1].content);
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
