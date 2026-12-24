import { tagKey } from '../../shared/tag';

export const PROVIDERS = ['google'] as const;
export type Provider = typeof PROVIDERS[number];
export const THINKING_LEVELS = ['low', 'medium'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export const DEFAULT_PROVIDER: Provider = 'google';
export const DEFAULT_MODEL = 'gemini-helium';
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'low';
export const DEFAULT_MODELS: Record<Provider, string> = { google: DEFAULT_MODEL };

export type Price = {
  input_per_mtok: number;
  cached_input_per_mtok: number;
  cache_write_per_mtok: number;
  output_per_mtok: number;
};

// USD / million tokens, reviewed 2026-12-24 (Gemini Developer API paid tier).
// Output pricing includes thinking tokens. Implicit caching has no separate write fee,
// so cache_write_per_mtok uses the standard input rate.
export const BUILTIN_PRICES: Record<Provider, Record<string, Price>> = {
  google: {
    'gemini-helium': {
      input_per_mtok: 1.50,
      cached_input_per_mtok: 0.075,
      cache_write_per_mtok: 1.50,
      output_per_mtok: 7.50,
    },
  },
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
  constructor(code: string, readonly unknownUsagePaths: string[] = []) { super(code); }
}

export const isProvider = (value: unknown): value is Provider => PROVIDERS.includes(value as Provider);
export const isThinkingLevel = (value: unknown): value is ThinkingLevel => THINKING_LEVELS.includes(value as ThinkingLevel);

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
export const ADDENDUM_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['new_info', 'addendum'],
  properties: { new_info: { type: 'boolean' }, addendum: { type: 'string' } },
};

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
    merges: {
      type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['target', 'sources'],
        properties: { target: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } } },
      },
    },
    renames: {
      type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['from', 'to'],
        properties: { from: { type: 'string' }, to: { type: 'string' } },
      },
    },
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

// Exact non-token metadata fields verified in live Gemini native generateContent responses.
export const IGNORED_USAGE_FIELDS: readonly string[] = ['serviceTier'];
export const MAX_UNKNOWN_USAGE_PATHS = 16;
export const MAX_USAGE_PATH_LENGTH = 128;

export function safeUsagePaths(paths: string[]): string[] {
  return [...new Set(paths.filter(path => path.length <= MAX_USAGE_PATH_LENGTH
    && /^(?:usage|usageMetadata)(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,63})+$/.test(path)))].slice(0, MAX_UNKNOWN_USAGE_PATHS);
}

const MODALITY_DETAIL_FIELDS = new Set(['promptTokensDetails', 'candidatesTokensDetails', 'cacheTokensDetails']);
const KNOWN_COUNT_FIELDS = new Set(['promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'cachedContentTokenCount', 'totalTokenCount']);

// Parse Gemini native generateContent usageMetadata strictly (fail-closed on unknown fields).
export function readUsage(value: unknown): Tokens | null {
  if (!record(value)) return null;
  const unknownPaths: string[] = [];
  let unrecognized = false;
  let valid = true;

  for (const [key, field] of Object.entries(value)) {
    if (IGNORED_USAGE_FIELDS.includes(key)) {
      if (typeof field !== 'string') valid = false;
      continue;
    }
    if (MODALITY_DETAIL_FIELDS.has(key)) {
      if (!Array.isArray(field)) { valid = false; continue; }
      for (const entry of field) {
        if (!record(entry)) { valid = false; continue; }
        for (const [subKey, subVal] of Object.entries(entry)) {
          if (subKey === 'modality') {
            if (typeof subVal !== 'string') valid = false;
          } else if (subKey === 'tokenCount') {
            if (!count(subVal)) valid = false;
          } else {
            unrecognized = true;
            if (unknownPaths.length < MAX_UNKNOWN_USAGE_PATHS) unknownPaths.push(`usageMetadata.${key}.${subKey}`);
          }
        }
      }
      continue;
    }
    if (!KNOWN_COUNT_FIELDS.has(key)) {
      unrecognized = true;
      if (unknownPaths.length < MAX_UNKNOWN_USAGE_PATHS) unknownPaths.push(`usageMetadata.${key}`);
      continue;
    }
    if (!count(field)) valid = false;
  }

  if (unrecognized) throw new AiError('usage_unrecognized', safeUsagePaths(unknownPaths));
  if (!valid || !count(value.promptTokenCount) || !count(value.candidatesTokenCount)) return null;

  const input = value.promptTokenCount;
  const cached = count(value.cachedContentTokenCount) ? value.cachedContentTokenCount : 0;
  const candidates = value.candidatesTokenCount;
  const thoughts = count(value.thoughtsTokenCount) ? value.thoughtsTokenCount : 0;
  if (cached > input) return null;

  let output = candidates + thoughts;
  if (count(value.totalTokenCount)) {
    if (value.totalTokenCount < input) return null;
    output = Math.max(output, value.totalTokenCount - input);
  }
  return { input, cached, output };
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
