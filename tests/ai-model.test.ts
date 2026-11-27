import { describe, expect, it } from 'vitest';
import { BUILTIN_PRICES, estimatedCost, japanDayStart, readUsage, tokenCost, validPrice, validateSummary } from '../src/server/ai/model';
import { estimateInputTokens, GATEWAY_ROUTES, requestBody } from '../src/server/ai/gateway';

const valid = { title: '記事の内容を表す日本語タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'],
  summary: 'これは日本語の記事の要約本文です。', tags: ['技術'], list_ids: [] };
const validate = (value: unknown) => validateSummary(JSON.stringify(value), [{ id: 'tag', name: '技術' }], [{ id: 'list', name: '開発', description: '開発関連' }]);
describe('AI output validation and provider differences', () => {
  it('accepts the required JSON shape and existing lists', () => {
    expect(validate({ ...valid, list_ids: ['list'] })).toEqual({ ...valid, hook: null, list_ids: ['list'], quote_translations: [] });
  });
  it.each([null, [], {}, { ...valid, other: true }, { ...valid, title: 123 }, { ...valid, title: '' },
    { ...valid, points: ['足りません'] }, { ...valid, points: Array(6).fill('多いです') }, { ...valid, tags: [] },
    { ...valid, tags: [1] }, { ...valid, list_ids: ['invented'] }, { ...valid, list_ids: [null] }, { ...valid, summary: 'English only' }])
  ('rejects malformed/invented output %#', value => { expect(() => validate(value)).toThrow(); });
  it('rejects empty/malformed JSON, fences and raw objects', () => {
    for (const value of ['', '{', '```json\n{}\n```', valid]) expect(() => validateSummary(value, [], [])).toThrow();
  });
  it('truncates overlong strings by Unicode codepoints without splitting pairs', () => {
    const summary = validate({ ...valid, title: '日😀'.repeat(40), summary: 'あ'.repeat(450), points: Array(3).fill('あ'.repeat(200)) });
    expect(Array.from(summary.title)).toHaveLength(40); expect(summary.title.endsWith('😀')).toBe(true);
    expect(summary.summary).toHaveLength(400); expect(summary.points[0]).toHaveLength(160);
  });
  it('canonicalizes existing tags, prioritizes them, deduplicates and keeps at most one new tag', () => {
    expect(validateSummary(JSON.stringify({ ...valid, tags: ['新規A', 'ｃｌｏｕｄｆｌａｒｅ', '新規B', '技術'] }),
      [{ id: 'one', name: 'Cloudflare' }, { id: 'two', name: '技術' }], []).tags).toEqual(['Cloudflare', '技術', '新規A']);
    expect(validate({ ...valid, tags: ['技術', '技術'] }).tags).toEqual(['技術']);
  });
  it('does not double-count OpenAI reasoning tokens and counts cached input separately', () => {
    expect(readUsage('openai', { prompt_tokens: 100, completion_tokens: 40,
      completion_tokens_details: { reasoning_tokens: 30 }, prompt_tokens_details: { cached_tokens: 60 } }))
      .toEqual({ input: 100, cached: 60, output: 40 });
  });
  it('reads DeepSeek cache hit/miss and rejects inconsistent counts', () => {
    expect(readUsage('deepseek', { prompt_tokens: 100, completion_tokens: 40, prompt_cache_hit_tokens: 70, prompt_cache_miss_tokens: 30 }))
      .toEqual({ input: 100, cached: 70, output: 40 });
    expect(readUsage('deepseek', { prompt_tokens: 100, completion_tokens: 40, prompt_cache_hit_tokens: 70, prompt_cache_miss_tokens: 40 })).toBeNull();
  });
  it('validates engy cache hit/miss without using them for discounts', () => {
    const usage = { prompt_tokens: 24430, completion_tokens: 1800, prompt_cache_hit_tokens: 20000 };
    expect(readUsage('engy', usage)).toEqual({ input: 24430, cached: 0, output: 1800 });
    expect(readUsage('engy', { ...usage, prompt_tokens_details: { cached_tokens: 20000 } }))
      .toEqual({ input: 24430, cached: 20000, output: 1800 });
    expect(readUsage('engy', { ...usage, prompt_cache_miss_tokens: 4430 }))
      .toEqual({ input: 24430, cached: 0, output: 1800 });
    for (const extra of [
      { prompt_cache_hit_tokens: 24431 }, { prompt_cache_hit_tokens: -1 }, { prompt_cache_hit_tokens: 1.5 },
      { prompt_cache_hit_tokens: Number.MAX_SAFE_INTEGER + 1 }, { prompt_cache_miss_tokens: 4431 },
      { prompt_cache_miss_tokens: -1 }, { prompt_cache_miss_tokens: 1.5 }, { prompt_cache_miss_tokens: '4430' },
    ]) expect(readUsage('engy', { ...usage, ...extra })).toBeNull();
    expect(readUsage('engy', { prompt_tokens: 24430, completion_tokens: 1800, prompt_cache_miss_tokens: 24431 })).toBeNull();
  });
  it.each(['openai', 'google'] as const)('rejects %s cache hit fields as unknown', provider => {
    expect(() => readUsage(provider, { prompt_tokens: 100, completion_tokens: 40, prompt_cache_hit_tokens: 70 }))
      .toThrow('usage_unrecognized');
  });
  it('conservatively includes Google thought tokens from total_tokens', () => {
    expect(readUsage('google', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 150 })).toEqual({ input: 100, cached: 0, output: 50 });
    expect(readUsage('google', { prompt_tokens: 100, completion_tokens: 70, total_tokens: 150 })?.output).toBe(70);
  });
  it.each([undefined, {}, { prompt_tokens: 5 }, { prompt_tokens: -1, completion_tokens: 5 },
    { prompt_tokens: 1, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } }])('retains the estimate for invalid usage %#', value => {
    expect(readUsage('openai', value)).toBeNull();
  });
  it('calculates cached-token costs and JST midnight without DST/host timezone', () => {
    expect(tokenCost({ input: 100, cached: 60, output: 20 }, { input_per_mtok: 1, cached_input_per_mtok: 0.1, cache_write_per_mtok: 1.25, output_per_mtok: 2 })).toBeCloseTo(0.000086, 10);
    expect(japanDayStart(Date.parse('2026-10-26T14:59:59.999Z'))).toBe(Date.parse('2026-10-25T15:00:00Z'));
    expect(japanDayStart(Date.parse('2026-10-26T15:00:00Z'))).toBe(Date.parse('2026-10-26T15:00:00Z'));
  });
  it('reserves all input at the higher write rate and settles the 4000-write/100-output reproduction', () => {
    const price = BUILTIN_PRICES.openai['gpt-6-luna'];
    const usage = readUsage('openai', { prompt_tokens: 4000, completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 4000 } });
    expect(usage).toEqual({ input: 4000, cached: 0, cacheWrite: 4000, output: 100 });
    expect(tokenCost(usage!, price)).toBeCloseTo(0.00055, 10);
    expect(estimatedCost(4000, 100, price)).toBeCloseTo(0.00055, 10);
    expect(estimatedCost(4000, 100, { ...price, cache_write_per_mtok: 0.05 })).toBeCloseTo(0.00045, 10);
    expect(readUsage('openai', { prompt_tokens: 10, completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 7 } })).toBeNull();
  });
  it.each(['openai', 'google', 'deepseek', 'engy'] as const)('rejects unknown %s usage fields rather than adding unreserved charges', provider => {
    for (const extra of [{ prompt_tokens_details: { new_tokens: 4000 } }, { new_tokens: 0 },
      { new_kind: 10 }, { completion_tokens_details: { new_kind: 10 } }, { new_tokens: -1 }]) {
      expect(() => readUsage(provider, { prompt_tokens: 4000, completion_tokens: 1800, ...extra })).toThrow('usage_unrecognized');
    }
  });
  it('requires finite nontrivial positive input/write/output prices and bounded cached input', () => {
    const price = BUILTIN_PRICES.openai['gpt-6-luna'];
    for (const key of ['input_per_mtok', 'cache_write_per_mtok', 'output_per_mtok']) {
      for (const n of [0, -1, 0.000999, NaN, Infinity, 1_000_001]) expect(validPrice({ ...price, [key]: n })).toBe(false);
    }
    expect(validPrice({ ...price, cached_input_per_mtok: 0 })).toBe(true);
    expect(validPrice({ ...price, cached_input_per_mtok: 0.11 })).toBe(false);
  });
  it('uses schema output for OpenAI/Google and JSON object for DeepSeek, with bounded output', () => {
    expect(requestBody('openai', 'gpt-6-luna', [], 100)).toMatchObject({ max_completion_tokens: 100, reasoning_effort: 'none', response_format: { type: 'json_schema', json_schema: { strict: true } } });
    expect(requestBody('google', 'gemini-2.5-flash-lite', [], 100)).toMatchObject({ max_tokens: 100, response_format: { type: 'json_schema' } });
    expect(requestBody('deepseek', 'deepseek-flash', [], 100)).toMatchObject({ thinking: { type: 'disabled' }, response_format: { type: 'json_object' } });
    expect(requestBody('deepseek', 'deepseek-flash', [], 64, true)).toMatchObject({ thinking: { type: 'disabled' } });
    expect(GATEWAY_ROUTES.google.path).toBe('google-ai-studio/v1beta/openai/chat/completions');
    expect(estimateInputTokens({ text: '日本語' })).toBeGreaterThan(9);
  });
});
