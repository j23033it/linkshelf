import { describe, expect, it } from 'vitest';
import { BUILTIN_PRICES, DEFAULT_MODEL, estimatedCost, isThinkingLevel, japanDayStart, readUsage, tokenCost, validPrice, validateSummary } from '../src/server/ai/model';
import { estimateInputTokens, geminiGatewayPath, maxOutputTokensFor, requestBody } from '../src/server/ai/gateway';

const valid = { title: '記事の内容を表す日本語タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'],
  summary: 'これは日本語の記事の要約本文です。', tags: ['技術'], list_ids: [] };
const validate = (value: unknown) => validateSummary(JSON.stringify(value), [{ id: 'tag', name: '技術' }], [{ id: 'list', name: '開発', description: '開発関連' }]);

describe('AI output validation and Gemini native usage accounting', () => {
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
  it('reads Gemini native usageMetadata including thinking tokens, cached input, modality details and serviceTier', () => {
    expect(readUsage({
      promptTokenCount: 2012,
      candidatesTokenCount: 336,
      thoughtsTokenCount: 1373,
      cachedContentTokenCount: 500,
      totalTokenCount: 3721,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: 932 }, { modality: 'IMAGE', tokenCount: 1080 }],
      candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 336 }],
      cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 500 }],
      serviceTier: 'standard',
    })).toEqual({ input: 2012, cached: 500, output: 1709 });
  });
  it('conservatively includes unattributed output tokens from totalTokenCount', () => {
    expect(readUsage({ promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 150 })).toEqual({ input: 100, cached: 0, output: 50 });
    expect(readUsage({ promptTokenCount: 100, candidatesTokenCount: 40, thoughtsTokenCount: 30, totalTokenCount: 150 })?.output).toBe(70);
  });
  it.each([undefined, {}, { promptTokenCount: 5 }, { promptTokenCount: -1, candidatesTokenCount: 5 },
    { promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 11 },
    { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 50 },
    { promptTokenCount: 10, candidatesTokenCount: 5, promptTokensDetails: 'bad' },
    { promptTokenCount: 10, candidatesTokenCount: 5, serviceTier: 123 }])('retains the estimate for invalid usage %#', value => {
    expect(readUsage(value)).toBeNull();
  });
  it('rejects unknown usageMetadata fields rather than adding unreserved charges', () => {
    for (const extra of [
      { toolUsePromptTokenCount: 10 },
      { newTokenCount: 0 },
      { promptTokensDetails: [{ modality: 'TEXT', tokenCount: 10, extraField: 1 }] },
      { cost: 0 },
    ]) {
      expect(() => readUsage({ promptTokenCount: 100, candidatesTokenCount: 50, ...extra })).toThrow('usage_unrecognized');
    }
  });
  it('calculates cached-token costs and JST midnight without DST/host timezone', () => {
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    expect(price).toEqual({ input_per_mtok: 1.50, cached_input_per_mtok: 0.075, cache_write_per_mtok: 1.50, output_per_mtok: 7.50 });
    expect(tokenCost({ input: 1000, cached: 500, output: 200 }, price)).toBeCloseTo(0.0022875, 10);
    expect(estimatedCost(1000, 200, price)).toBeCloseTo(0.003, 10);
    expect(japanDayStart(Date.parse('2026-10-26T14:59:59.999Z'))).toBe(Date.parse('2026-10-25T15:00:00Z'));
    expect(japanDayStart(Date.parse('2026-10-26T15:00:00Z'))).toBe(Date.parse('2026-10-26T15:00:00Z'));
  });
  it('requires finite nontrivial positive input/write/output prices and bounded cached input', () => {
    const price = BUILTIN_PRICES.google[DEFAULT_MODEL];
    for (const key of ['input_per_mtok', 'cache_write_per_mtok', 'output_per_mtok']) {
      for (const n of [0, -1, 0.000999, NaN, Infinity, 1_000_001]) expect(validPrice({ ...price, [key]: n })).toBe(false);
    }
    expect(validPrice({ ...price, cached_input_per_mtok: 0 })).toBe(true);
    expect(validPrice({ ...price, cached_input_per_mtok: 1.51 })).toBe(false);
  });
  it('builds Gemini native generateContent request payloads with thinkingLevel and JSON schema', () => {
    expect(isThinkingLevel('low')).toBe(true);
    expect(isThinkingLevel('medium')).toBe(true);
    expect(isThinkingLevel('high')).toBe(false);
    expect(maxOutputTokensFor('low')).toBe(2048);
    expect(maxOutputTokensFor('medium')).toBe(4096);
    const body = requestBody([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }], 2048, 'low');
    expect(body).toMatchObject({
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      generationConfig: {
        maxOutputTokens: 2048,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingLevel: 'low' },
      },
    });
    expect(geminiGatewayPath('gemini-helium')).toBe('google-ai-studio/v1beta/models/gemini-helium:generateContent');
    expect(estimateInputTokens({ text: '日本語' })).toBeGreaterThan(9);
  });
});
