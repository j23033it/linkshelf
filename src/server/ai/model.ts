import { tagKey } from '../../shared/tag';

export const PROVIDERS = ['openai', 'google', 'deepseek', 'engy'] as const;
export type Provider = typeof PROVIDERS[number];
export type Price = { input_per_mtok: number; cached_input_per_mtok: number; cache_write_per_mtok: number; output_per_mtok: number;
  accounting?: 'google_free_tier' };
// An explicit service policy, never accepted as a user-supplied zero price.
export const GOOGLE_FREE_TIER_PRICE: Price = { input_per_mtok: 0, cached_input_per_mtok: 0, cache_write_per_mtok: 0,
  output_per_mtok: 0, accounting: 'google_free_tier' };
// AI Studio で 2026-10-29 に確認した無料枠の値。
export const GOOGLE_FREE_TIER_LIMITS: Record<string, { rpm: number; tpm: number; rpd: number }> = {
  'gemini-3.1-flash-lite': { rpm: 15, tpm: 250_000, rpd: 500 },
};
export function isGoogleFreeTier(provider: Provider, price: Price) {
  return provider === 'google' && price.accounting === 'google_free_tier'
    && [price.input_per_mtok, price.cached_input_per_mtok, price.cache_write_per_mtok, price.output_per_mtok].every(n => n === 0);
}
export const DEFAULT_MODELS: Record<Provider, string> = {
  openai: 'gpt-6-luna', google: 'gemini-3.1-flash-lite', deepseek: 'deepseek-flash',
  engy: 'deepseek-v4.1-flash-1017',
};
// USD / million tokens, reviewed 2026-10-26. DeepSeek uses peak pricing.
export const BUILTIN_PRICES: Record<Provider, Record<string, Price>> = {
  openai: { 'gpt-6-luna': { input_per_mtok: 0.10, cached_input_per_mtok: 0.01, cache_write_per_mtok: 0.125, output_per_mtok: 0.50 } },
  google: {
    'gemini-3.5-flash-lite': GOOGLE_FREE_TIER_PRICE,
    'gemini-3.1-flash-lite': GOOGLE_FREE_TIER_PRICE,
    'gemini-2.5-flash-lite': GOOGLE_FREE_TIER_PRICE,
  },
  deepseek: { 'deepseek-flash': { input_per_mtok: 0.30, cached_input_per_mtok: 0.006, cache_write_per_mtok: 0.30, output_per_mtok: 1.20 } },
  // https://engy.ai/pricing (2026-10-26): input .03, output .12, cached .006.
  engy: { 'deepseek-v4.1-flash-1017': { input_per_mtok: 0.03, cached_input_per_mtok: 0.006, cache_write_per_mtok: 0.03, output_per_mtok: 0.12 } },
};
export function validPrice(value: unknown): value is Price & Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const p = value as Price;
  return [p.input_per_mtok, p.cache_write_per_mtok, p.output_per_mtok]
    .every(n => Number.isFinite(n) && n >= 0.001 && n <= 1_000_000)
    && Number.isFinite(p.cached_input_per_mtok) && p.cached_input_per_mtok >= 0 && p.cached_input_per_mtok <= p.input_per_mtok;
}
export type CallDiagnostics = { http_status: number | null; duration_ms: number };
export class AiError extends Error {
  diagnostics?: CallDiagnostics;
  retryDelayMs?: number;
  dailyQuota?: boolean;
  constructor(code: string, readonly unknownUsagePaths: string[] = []) { super(code); }
}
export const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider);
export type Tag = { id: string; name: string; aliases?: string[] };
export type List = { id: string; name: string; description: string };
export type QuoteTranslation = { id: string; text: string };
export type Summary = { title: string; points: string[]; summary: string; hook?: string | null; tags: string[]; list_ids: string[]; quote_translations: QuoteTranslation[] };
export const SUMMARY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['title', 'points', 'summary', 'hook', 'tags', 'list_ids', 'quote_translations'],
  properties: {
    title: { type: 'string' }, hook: { type: 'string' }, points: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } }, list_ids: { type: 'array', items: { type: 'string' } },
    quote_translations: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'text'],
      properties: { id: { type: 'string' }, text: { type: 'string' } } } },
  },
};
export type Addendum = { new_info: boolean; addendum: string };
export const ADDENDUM_SCHEMA = { type: 'object', additionalProperties: false, required: ['new_info', 'addendum'],
  properties: { new_info: { type: 'boolean' }, addendum: { type: 'string' } } };
export function validateAddendum(content: unknown): Addendum {
  let data: unknown;
  try { data = typeof content === 'string' ? JSON.parse(content) : null; } catch { throw new AiError('invalid_ai_output'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AiError('invalid_ai_output');
  const value = data as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'addendum,new_info' || typeof value.new_info !== 'boolean'
    || typeof value.addendum !== 'string' || Array.from(value.addendum).length > 300
    || /[\u0000-\u001f]/.test(value.addendum)
    || (value.new_info ? !value.addendum.trim() || !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value.addendum) : value.addendum !== ''))
    throw new AiError('invalid_ai_output');
  return { new_info: value.new_info, addendum: value.addendum.trim() };
}
export const TAG_SUGGESTIONS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['merges', 'renames'],
  properties: {
    merges: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['target', 'sources'],
      properties: { target: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } } } } },
    renames: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['from', 'to'],
      properties: { from: { type: 'string' }, to: { type: 'string' } } } },
  },
};
export const textLimit = (text: string, max: number) => Array.from(text).slice(0, max).join('');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const japaneseText = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function selectQuoteTranslations(quotedContent: string | null): QuoteTranslation[] {
  let quotes: unknown;
  try { quotes = JSON.parse(quotedContent ?? '[]'); } catch { return []; }
  if (!Array.isArray(quotes)) return [];

  const targets = new Map<string, string>();
  for (const quote of quotes) {
    if (!record(quote)) continue;
    const { post_id: id, text } = quote;
    if (typeof id !== 'string' || !id || targets.has(id) || typeof text !== 'string'
      || text.length > 1000 || !text.trim() || japaneseText.test(text)) continue;
    targets.set(id, text);
    if (targets.size === 5) break;
  }
  return Array.from(targets, ([id, text]) => ({ id, text }));
}

function validateQuoteTranslations(value: unknown, targetIds: ReadonlySet<string>): QuoteTranslation[] {
  if (!targetIds.size || !Array.isArray(value)) return [];
  const translations = new Map<string, string>();
  for (const entry of value) {
    if (!record(entry)) continue;
    const { id, text } = entry;
    if (typeof id !== 'string' || !targetIds.has(id) || translations.has(id) || typeof text !== 'string'
      || !text.trim() || !japaneseText.test(text) || /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)
      || Array.from(text).length > 2000) continue;
    translations.set(id, text);
    if (translations.size === targetIds.size) break;
  }
  return Array.from(translations, ([id, text]) => ({ id, text }));
}

export function validateSummary(content: unknown, tags: Tag[], lists: List[], translationIds: ReadonlySet<string> = new Set()): Summary {
  let data: unknown;
  try { data = typeof content === 'string' ? JSON.parse(content) : null; } catch { throw new AiError('invalid_ai_output'); }
  if (!record(data) || Object.keys(data).filter(key => key !== 'hook' && key !== 'quote_translations').sort().join(',') !== 'list_ids,points,summary,tags,title') throw new AiError('invalid_ai_output');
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
  if (![title, summary, ...points].every(value => japaneseText.test(value))) throw new AiError('invalid_ai_language');
  const existing = new Map(tags.map(tag => [tagKey(tag.name), tag.name]));
  const aliases = new Map(tags.flatMap(tag => (tag.aliases ?? []).map(alias => [tagKey(alias), tag.name])));
  const canonical = (value: string) => existing.get(tagKey(value)) ?? aliases.get(tagKey(value)) ?? value;
  const proposed = [...new Set(array(data.tags, 1, 4).map(value => string(value, 64)).map(canonical))];
  const selected = proposed.filter(value => existing.has(tagKey(value)));
  const added = proposed.find(value => !existing.has(tagKey(value)));
  if (added) selected.push(added);
  const validIds = new Set(lists.map(list => list.id));
  const listIds = [...new Set(array(data.list_ids, 0, 100).map(value => string(value, 100)))];
  if (listIds.some(id => !validIds.has(id))) throw new AiError('invalid_ai_list');
  const hookText = typeof data.hook === 'string' ? data.hook.replace(/[\r\n]+/g, ' ').trim() : '';
  const hook = hookText && Array.from(hookText).length <= 60 ? hookText : null;
  return { title, summary, points, hook, tags: selected.slice(0, 4), list_ids: listIds,
    quote_translations: validateQuoteTranslations(data.quote_translations, translationIds) };
}
export type Tokens = { input: number; cached: number; output: number; cacheWrite?: number };
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
// Exact paths only. No wildcard or "cost" name heuristic: an addition needs
// documented, non-token accounting semantics. engy docs do not list any yet.
export const IGNORED_USAGE_FIELDS: Record<Provider, readonly string[]> = {
  openai: [], google: [], deepseek: [], engy: [],
};
export const MAX_UNKNOWN_USAGE_PATHS = 16;
export const MAX_USAGE_PATH_LENGTH = 128;
export function safeUsagePaths(paths: string[]): string[] {
  return [...new Set(paths.filter(path => path.length <= MAX_USAGE_PATH_LENGTH
    && /^usage(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,63})+$/.test(path)))].slice(0, MAX_UNKNOWN_USAGE_PATHS);
}
export function readUsage(provider: Provider, value: unknown): Tokens | null {
  if (!record(value)) return null;
  // Only accept fields whose accounting semantics fit the reservation. A new
  // field needs review before any further paid calls, even if its value is zero.
  const known = new Set(['prompt_tokens', 'completion_tokens', 'total_tokens',
    ...(provider === 'deepseek' || provider === 'engy' ? ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'] : []),
    'prompt_tokens_details.cached_tokens', 'prompt_tokens_details.cache_write_tokens',
    // OpenAI-style reasoning tokens (engy / DeepSeek report them too); see the output rule below.
    ...(provider === 'google' ? [] : ['completion_tokens_details.reasoning_tokens'])]);
  const unknownPaths: string[] = [];
  let unrecognized = false;
  function scan(obj: Record<string, unknown>, prefix = ''): boolean {
    let valid = true;
    for (const [key, n] of Object.entries(obj)) {
      const path = prefix + key;
      if (path === 'prompt_tokens_details' || path === 'completion_tokens_details') {
        if (!record(n)) valid = false;
        else if (!scan(n, path + '.')) valid = false;
      } else {
        if (IGNORED_USAGE_FIELDS[provider].includes(path)) continue;
        if (!known.has(path)) {
          unrecognized = true;
          if (unknownPaths.length < MAX_UNKNOWN_USAGE_PATHS) unknownPaths.push(`usage.${path}`);
        } else if (!count(n)) valid = false;
      }
    }
    return valid;
  }
  const valid = scan(value);
  if (unrecognized) throw new AiError('usage_unrecognized', safeUsagePaths(unknownPaths));
  if (!valid || !count(value.prompt_tokens) || !count(value.completion_tokens)) return null;
  const input = value.prompt_tokens;
  if (provider === 'engy') {
    const hit = value.prompt_cache_hit_tokens, miss = value.prompt_cache_miss_tokens;
    if (count(hit) && hit > input || count(miss) && miss > input) return null;
    if (count(hit) && count(miss) && miss !== input - hit) return null;
  }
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
  // Reasoning is normally inside completion_tokens. If the numbers show it is not
  // (reasoning > completion, or total exceeds prompt + completion), count it on top.
  if (provider !== 'google' && record(value.completion_tokens_details) && 'reasoning_tokens' in value.completion_tokens_details) {
    const reasoning = value.completion_tokens_details.reasoning_tokens;
    if (!count(reasoning)) return null;
    if (reasoning > output) output += reasoning;
  }
  if (provider !== 'google' && count(value.total_tokens)) output = Math.max(output, value.total_tokens - input);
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

export function pacificDayStart(now: number): number {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = (time: number) => Object.fromEntries(formatter.formatToParts(time).map(part => [part.type, Number(part.value)]));
  const date = parts(now);
  const midnight = Date.UTC(date.year, date.month - 1, date.day);
  // At UTC midnight it is still the previous afternoon in Los Angeles; its offset
  // is also the offset at local midnight, before either DST transition at 2 AM.
  const local = parts(midnight);
  const offset = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - midnight;
  return midnight - offset;
}
