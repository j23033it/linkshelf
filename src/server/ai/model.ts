export const PROVIDERS = ['openai', 'google', 'deepseek', 'engy'] as const;
export type Provider = typeof PROVIDERS[number];
export type Price = { input_per_mtok: number; cached_input_per_mtok: number; cache_write_per_mtok: number; output_per_mtok: number };
export const DEFAULT_MODELS: Record<Provider, string> = {
  openai: 'gpt-6-luna', google: 'gemini-3.5-flash-lite', deepseek: 'deepseek-flash',
  engy: 'deepseek-v4.1-flash-1017',
};
// USD / million tokens, reviewed 2026-10-26. DeepSeek uses peak pricing.
export const BUILTIN_PRICES: Record<Provider, Record<string, Price>> = {
  openai: { 'gpt-6-luna': { input_per_mtok: 0.10, cached_input_per_mtok: 0.01, cache_write_per_mtok: 0.125, output_per_mtok: 0.50 } },
  google: {
    'gemini-3.5-flash-lite': { input_per_mtok: 0.30, cached_input_per_mtok: 0.03, cache_write_per_mtok: 0.30, output_per_mtok: 2.50 },
    'gemini-2.5-flash-lite': { input_per_mtok: 0.10, cached_input_per_mtok: 0.01, cache_write_per_mtok: 0.10, output_per_mtok: 0.40 },
  },
  deepseek: { 'deepseek-flash': { input_per_mtok: 0.30, cached_input_per_mtok: 0.006, cache_write_per_mtok: 0.30, output_per_mtok: 1.20 } },
  engy: { 'deepseek-v4.1-flash-1017': { input_per_mtok: 0.30, cached_input_per_mtok: 0.006, cache_write_per_mtok: 0.30, output_per_mtok: 1.20 } },
};
export function validPrice(value: unknown): value is Price & Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const p = value as Price;
  return [p.input_per_mtok, p.cache_write_per_mtok, p.output_per_mtok]
    .every(n => Number.isFinite(n) && n >= 0.001 && n <= 1_000_000)
    && Number.isFinite(p.cached_input_per_mtok) && p.cached_input_per_mtok >= 0 && p.cached_input_per_mtok <= p.input_per_mtok;
}
export class AiError extends Error {}
export const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider);
export type Tag = { id: string; name: string };
export type List = { id: string; name: string; description: string };
export type Summary = { title: string; points: string[]; summary: string; tags: string[]; list_ids: string[] };
export const SUMMARY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['title', 'points', 'summary', 'tags', 'list_ids'],
  properties: {
    title: { type: 'string' }, points: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } }, list_ids: { type: 'array', items: { type: 'string' } },
  },
};
export const textLimit = (text: string, max: number) => Array.from(text).slice(0, max).join('');
const tagKey = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function validateSummary(content: unknown, tags: Tag[], lists: List[]): Summary {
  let data: unknown;
  try { data = typeof content === 'string' ? JSON.parse(content) : null; } catch { throw new AiError('invalid_ai_output'); }
  if (!record(data) || Object.keys(data).sort().join(',') !== 'list_ids,points,summary,tags,title') throw new AiError('invalid_ai_output');
  const string = (value: unknown, max: number) => {
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new AiError('invalid_ai_output');
    return textLimit(value.trim(), max);
  };
  const array = (value: unknown, min: number, max: number) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) throw new AiError('invalid_ai_output');
    return value;
  };
  const title = string(data.title, 40), summary = string(data.summary, 400);
  const points = array(data.points, 3, 5).map(value => string(value, 160));
  // Prompt asks for Japanese; reject wholly non-Japanese prose as well.
  if (![title, summary, ...points].every(value => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value))) throw new AiError('invalid_ai_language');
  const existing = new Map(tags.map(tag => [tagKey(tag.name), tag.name]));
  const proposed = [...new Set(array(data.tags, 1, 4).map(value => string(value, 64)).map(value => existing.get(tagKey(value)) ?? value))];
  const selected = proposed.filter(value => existing.has(tagKey(value)));
  const added = proposed.find(value => !existing.has(tagKey(value)));
  if (added) selected.push(added);
  const validIds = new Set(lists.map(list => list.id));
  const listIds = [...new Set(array(data.list_ids, 0, 100).map(value => string(value, 100)))];
  if (listIds.some(id => !validIds.has(id))) throw new AiError('invalid_ai_list');
  return { title, summary, points, tags: selected.slice(0, 4), list_ids: listIds };
}
export type Tokens = { input: number; cached: number; output: number; cacheWrite?: number };
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export function readUsage(provider: Provider, value: unknown): Tokens | null {
  if (!record(value)) return null;
  // Only accept fields whose accounting semantics fit the reservation. A new
  // field needs review before any further paid calls, even if its value is zero.
  const known = new Set(['prompt_tokens', 'completion_tokens', 'total_tokens',
    ...(provider === 'deepseek' ? ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'] : []),
    'prompt_tokens_details.cached_tokens', 'prompt_tokens_details.cache_write_tokens',
    ...(provider === 'openai' ? ['completion_tokens_details.reasoning_tokens'] : [])]);
  function scan(obj: Record<string, unknown>, prefix = ''): boolean {
    let valid = true;
    for (const [key, n] of Object.entries(obj)) {
      const path = prefix + key;
      if (path === 'prompt_tokens_details' || path === 'completion_tokens_details') {
        if (!record(n)) valid = false;
        else if (!scan(n, path + '.')) valid = false;
      } else {
        if (!known.has(path)) throw new AiError('usage_unrecognized');
        if (!count(n)) valid = false;
      }
    }
    return valid;
  }
  if (!scan(value) || !count(value.prompt_tokens) || !count(value.completion_tokens)) return null;
  const input = value.prompt_tokens;
  let cached = 0, cacheWrite = 0, output = value.completion_tokens;
  if (provider === 'deepseek') {
    if (count(value.prompt_cache_hit_tokens)) cached = value.prompt_cache_hit_tokens;
    if (count(value.prompt_cache_miss_tokens) && cached + value.prompt_cache_miss_tokens !== input) return null;
  } else if (record(value.prompt_tokens_details) && count(value.prompt_tokens_details.cached_tokens)) cached = value.prompt_tokens_details.cached_tokens;
  if (record(value.prompt_tokens_details) && 'cache_write_tokens' in value.prompt_tokens_details) {
    if (!count(value.prompt_tokens_details.cache_write_tokens)) return null;
    cacheWrite = value.prompt_tokens_details.cache_write_tokens;
  }
  if (provider === 'google' && count(value.total_tokens)) output = Math.max(output, value.total_tokens - input);
  if (cached + cacheWrite > input) return null;
  return { input, cached, output, ...(cacheWrite ? { cacheWrite } : {}) };
}
export const tokenCost = (tokens: Tokens, price: Price) =>
  ((tokens.input - tokens.cached - (tokens.cacheWrite ?? 0)) * price.input_per_mtok
    + tokens.cached * price.cached_input_per_mtok + (tokens.cacheWrite ?? 0) * price.cache_write_per_mtok
    + tokens.output * price.output_per_mtok) / 1_000_000;
export const estimatedCost = (input: number, output: number, price: Price) =>
  (input * Math.max(price.input_per_mtok, price.cache_write_per_mtok) + output * price.output_per_mtok) / 1_000_000;
export function japanDayStart(now: number) {
  const offset = 9 * 60 * 60 * 1000;
  return Math.floor((now + offset) / 86_400_000) * 86_400_000 - offset;
}
