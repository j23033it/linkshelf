import { describe, expect, it, vi, afterEach } from 'vitest';
import { AiError, BUILTIN_PRICES, IGNORED_USAGE_FIELDS, readUsage, safeUsagePaths } from '../src/server/ai/model';
import { AI_TEST_TIMEOUT_MS, AI_TIMEOUT_MS, gatewayCall, requestBody } from '../src/server/ai/gateway';
import { AI_LEASE_MS } from '../src/server/ai/process';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';

afterEach(() => vi.restoreAllMocks());
describe('bounded AI diagnostics and documented thinking options', () => {
  it.each([false, true])('minimizes Gemini 3.5 thinking and disables only supported 2.5 models (test=%s)', test => {
    for (const [model, effort] of [['gemini-3.5-flash-lite', 'minimal'], ['gemini-3.1-flash-lite', 'minimal'],
      ['gemini-2.5-flash-lite', 'none'], ['gemini-2.5-flash', 'none'], ['gemini-2.5-pro', 'low']]) {
      const body = requestBody('google', model, [], 64, test);
      expect(body).toMatchObject({ reasoning_effort: effort, max_tokens: 64 });
      expect(body).not.toHaveProperty('extra_body');
    }
    for (const model of ['gemini-3.8-flash', 'custom-model', 'gemini-2.5-flash-image']) {
      expect(requestBody('google', model, [], 64, test)).not.toHaveProperty('reasoning_effort');
    }
  });
  it('collects all unknown field names without any values and preserves fail-closed for engy', () => {
    expect(IGNORED_USAGE_FIELDS.engy).toEqual([]);
    try {
      readUsage('engy', { prompt_tokens: 1289, completion_tokens: 64, cost: 'private-value', total_cost: 0,
        prompt_tokens_details: { cached_tokens: 0, audio_tokens: 0 }, completion_tokens_details: { future_tokens: 0 } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AiError);
      expect((error as AiError).unknownUsagePaths).toEqual(['usage.cost', 'usage.total_cost', 'usage.prompt_tokens_details.audio_tokens', 'usage.completion_tokens_details.future_tokens']);
      expect(JSON.stringify(error)).not.toContain('private-value');
    }
  });
  it('bounds and sanitizes hostile field names while still stopping', () => {
    const fields = Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`unknown_${n}`, 'private-value']));
    try { readUsage('engy', { prompt_tokens: 1, completion_tokens: 1, ...fields }); expect.unreachable(); }
    catch (error) { expect((error as AiError).unknownUsagePaths).toHaveLength(16); expect(JSON.stringify(error).length).toBeLessThan(2200); }
    expect(safeUsagePaths(['usage.cost', 'usage.cost', 'usage.bad\nkey', `usage.${'x'.repeat(200)}`, 'usage.<script>', 'api_key'])).toEqual(['usage.cost']);
    try { readUsage('engy', { prompt_tokens: 1, completion_tokens: 1, ['private\nkey']: 1 }); expect.unreachable(); }
    catch (error) { expect(error).toMatchObject({ message: 'usage_unrecognized', unknownUsagePaths: [] }); }
  });
  it('accepts the documented engy cached token path but rejects new token and monetary fields even at zero', () => {
    expect(readUsage('engy', { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } })).toEqual({ input: 10, cached: 4, output: 2 });
    for (const extra of [{ new_tokens: 0 }, { cost: 0 }, { total_cost: 0 }, { completion_tokens_details: { future_tokens: 0 } }]) {
      expect(() => readUsage('engy', { prompt_tokens: 10, completion_tokens: 2, ...extra })).toThrow('usage_unrecognized');
    }
  });
  it('accepts reasoning_tokens for engy/DeepSeek as included in completion, and counts them on top when they cannot be', () => {
    for (const provider of ['engy', 'deepseek', 'openai'] as const) {
      expect(readUsage(provider, { prompt_tokens: 1289, completion_tokens: 64, total_tokens: 1353, completion_tokens_details: { reasoning_tokens: 0 } }))
        .toEqual({ input: 1289, cached: 0, output: 64 });
      expect(readUsage(provider, { prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 } }))
        .toEqual({ input: 100, cached: 0, output: 50 });
      expect(readUsage(provider, { prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 80 } }))
        .toEqual({ input: 100, cached: 0, output: 130 });
      expect(readUsage(provider, { prompt_tokens: 100, completion_tokens: 50, total_tokens: 200 })).toEqual({ input: 100, cached: 0, output: 100 });
      expect(readUsage(provider, { prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: -1 } })).toBeNull();
    }
    expect(() => readUsage('google', { prompt_tokens: 1, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 0 } })).toThrow('usage_unrecognized');
  });
  it('uses the documented provider base plus Google OpenAI suffix/Bearer with one attempt and no payload logging', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValue(Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    const env = { CF_ACCOUNT_ID: 'account', AI_GATEWAY_ID: 'gateway', CF_AIG_TOKEN: 'gateway-fixture-key' } as Bindings;
    const result = await gatewayCall(env, 'google', 'provider-fixture-key', requestBody('google', 'gemini-3.5-flash-lite', [], 64), BUILTIN_PRICES.google['gemini-3.5-flash-lite'], calls);
    expect(calls).toHaveBeenCalledOnce();
    expect(calls.mock.calls[0][0]).toBe('https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/openai/chat/completions');
    const headers = new Headers(calls.mock.calls[0][1]?.headers);
    expect(headers.get('Authorization')).toBe('Bearer provider-fixture-key');
    expect(headers.get('cf-aig-authorization')).toBe('Bearer gateway-fixture-key');
    expect(headers.get('cf-aig-collect-log-payload')).toBe('false');
    expect(headers.get('cf-aig-max-attempts')).toBe('1');
    expect(headers.get('cf-aig-request-timeout')).toBe(String(AI_TIMEOUT_MS));
    expect(result.diagnostics).toEqual({ http_status: 200, duration_ms: expect.any(Number) });
    expect(3 * AI_TIMEOUT_MS).toBeLessThan(AI_LEASE_MS); expect(AI_TEST_TIMEOUT_MS).toBeLessThan(30_000);
  });
  it.each([false, true])('times out before headers with safe timing and null HTTP status (test=%s)', async test => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const signals = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(5));
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('private-upstream-error')), { once: true });
    }));
    await expect(gatewayCall({} as Bindings, 'openai', 'fixture-key', {}, BUILTIN_PRICES.openai['gpt-6-luna'], calls, test ? 'test' : 'summary'))
      .rejects.toMatchObject({ message: 'ai_timeout', diagnostics: { http_status: null, duration_ms: expect.any(Number) } });
    expect(signals).toHaveBeenCalledWith(test ? AI_TEST_TIMEOUT_MS : AI_TIMEOUT_MS);
    expect(calls).toHaveBeenCalledOnce();
  });
});
