import { describe, expect, it, vi, afterEach } from 'vitest';
import { AiError, BUILTIN_PRICES, DEFAULT_MODEL, IGNORED_USAGE_FIELDS, readUsage, safeUsagePaths } from '../src/server/ai/model';
import { AI_TEST_TIMEOUT_MS, AI_TIMEOUT_MS, gatewayCall, requestBody } from '../src/server/ai/gateway';
import { AI_LEASE_MS } from '../src/server/ai/process';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';

afterEach(() => vi.restoreAllMocks());

describe('bounded AI diagnostics and Gemini native gateway behavior', () => {
  it.each(['low', 'medium'] as const)('passes explicit thinkingLevel=%s in generationConfig.thinkingConfig', level => {
    const body = requestBody([{ role: 'user', content: 'test' }], 256, level, true);
    expect(body.generationConfig).toMatchObject({
      maxOutputTokens: 256,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: level },
    });
  });
  it('collects all unknown usageMetadata field names without exposing values', () => {
    expect(IGNORED_USAGE_FIELDS).toEqual(['serviceTier']);
    try {
      readUsage({
        promptTokenCount: 1289, candidatesTokenCount: 64,
        cost: 'private-value', toolUsePromptTokenCount: 0,
        promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1289, secretTag: 'hidden' }],
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AiError);
      expect((error as AiError).unknownUsagePaths).toEqual([
        'usageMetadata.cost',
        'usageMetadata.toolUsePromptTokenCount',
        'usageMetadata.promptTokensDetails.secretTag',
      ]);
      expect(JSON.stringify(error)).not.toContain('private-value');
      expect(JSON.stringify(error)).not.toContain('hidden');
    }
  });
  it('bounds and sanitizes hostile field names while still stopping', () => {
    const fields = Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`unknown_${n}`, 'private-value']));
    try { readUsage({ promptTokenCount: 1, candidatesTokenCount: 1, ...fields }); expect.unreachable(); }
    catch (error) { expect((error as AiError).unknownUsagePaths).toHaveLength(16); expect(JSON.stringify(error).length).toBeLessThan(2200); }
    expect(safeUsagePaths([
      'usageMetadata.cost', 'usageMetadata.cost', 'usage.legacy_field',
      'usageMetadata.bad\nkey', `usageMetadata.${'x'.repeat(200)}`, 'usageMetadata.<script>', 'api_key',
    ])).toEqual(['usageMetadata.cost', 'usage.legacy_field']);
    try { readUsage({ promptTokenCount: 1, candidatesTokenCount: 1, ['private\nkey']: 1 }); expect.unreachable(); }
    catch (error) { expect(error).toMatchObject({ message: 'usage_unrecognized', unknownUsagePaths: [] }); }
  });
  it('uses Cloudflare AI Gateway Google AI Studio native path and x-goog-api-key with one attempt and no payload logging', async () => {
    const calls = vi.fn<Fetcher>().mockResolvedValue(Response.json({
      candidates: [{ content: { parts: [{ text: 'thought', thought: true }, { text: '{"ok":true}' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 5, totalTokenCount: 17, serviceTier: 'standard' },
    }));
    const env = { CF_ACCOUNT_ID: 'account', AI_GATEWAY_ID: 'gateway', CF_AIG_TOKEN: 'gateway-fixture-key' } as Bindings;
    const result = await gatewayCall(env, DEFAULT_MODEL, 'provider-fixture-key', requestBody([{ role: 'user', content: 'hi' }], 256, 'low', true), BUILTIN_PRICES.google[DEFAULT_MODEL], calls);
    expect(calls).toHaveBeenCalledOnce();
    expect(calls.mock.calls[0][0]).toBe('https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/models/gemini-helium:generateContent');
    const headers = new Headers(calls.mock.calls[0][1]?.headers);
    expect(headers.get('x-goog-api-key')).toBe('provider-fixture-key');
    expect(headers.get('Authorization')).toBeNull();
    expect(headers.get('cf-aig-authorization')).toBe('Bearer gateway-fixture-key');
    expect(headers.get('cf-aig-collect-log-payload')).toBe('false');
    expect(headers.get('cf-aig-max-attempts')).toBe('1');
    expect(headers.get('cf-aig-request-timeout')).toBe(String(AI_TIMEOUT_MS));
    expect(result.content).toBe('{"ok":true}');
    expect(result.complete).toBe(true);
    expect(result.usage).toEqual({ input: 10, cached: 0, output: 7 });
    expect(result.diagnostics).toEqual({ http_status: 200, duration_ms: expect.any(Number) });
    expect(2 * AI_TIMEOUT_MS).toBeLessThan(AI_LEASE_MS);
    expect(AI_TEST_TIMEOUT_MS).toBe(25_000);
    expect(AI_TEST_TIMEOUT_MS).toBeLessThan(30_000);
  });
  it.each([false, true])('times out before headers with safe timing and null HTTP status (test=%s)', async test => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const signals = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(5));
    const calls = vi.fn<Fetcher>().mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('private-upstream-error')), { once: true });
    }));
    const body = requestBody([{ role: 'user', content: 'hi' }], 256, 'low', test);
    await expect(gatewayCall({} as Bindings, DEFAULT_MODEL, 'fixture-key', body, BUILTIN_PRICES.google[DEFAULT_MODEL], calls, test ? 'test' : 'summary'))
      .rejects.toMatchObject({ message: 'ai_timeout', diagnostics: { http_status: null, duration_ms: expect.any(Number) } });
    expect(signals).toHaveBeenCalledWith(test ? AI_TEST_TIMEOUT_MS : AI_TIMEOUT_MS);
    expect(calls).toHaveBeenCalledOnce();
  });
});
