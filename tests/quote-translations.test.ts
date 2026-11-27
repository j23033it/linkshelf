import { describe, expect, it } from 'vitest';
import { selectQuoteTranslations, SUMMARY_SCHEMA, validateSummary } from '../src/server/ai/model';

const base = { title: '日本語の題名', points: ['要点一', '要点二', '要点三'], summary: '日本語の本文', tags: ['技術'], list_ids: [] };
const quote = (post_id: string, text: string) => ({ post_id, text, url: 'https://x.com/a/status/' + post_id, author: { name: 'A', screen_name: 'a' } });

describe('quote translation targets', () => {
  it('selects the first five distinct eligible quotes in order', () => {
    const atLimit = 'a'.repeat(1000);
    const quotes = [
      quote('han', 'English 山'), quote('kana', 'English あ'), quote('katakana', 'English ア'),
      quote('long', 'a'.repeat(1001)), quote('blank', ' \n '),
      quote('1', atLimit), quote('1', 'Duplicate'), quote('2', 'Two'), quote('3', 'Three'),
      quote('4', 'Four'), quote('5', 'Five'), quote('6', 'Six'),
    ];
    expect(selectQuoteTranslations(JSON.stringify(quotes))).toEqual([
      { id: '1', text: atLimit }, { id: '2', text: 'Two' }, { id: '3', text: 'Three' },
      { id: '4', text: 'Four' }, { id: '5', text: 'Five' },
    ]);
  });

  it.each([null, '{', '{}', '[null,42,{},{"post_id":9,"text":"English"},{"post_id":"9","text":42}]'])
  ('treats missing, broken or malformed stored quotes as empty (%s)', quoted => {
    expect(selectQuoteTranslations(quoted)).toEqual([]);
  });
});

describe('optional quote translations in summary validation', () => {
  const valid = { id: '1', text: '日本語訳\r\n二行目' };
  const read = (quote_translations: unknown) =>
    validateSummary(JSON.stringify({ ...base, quote_translations }), [], [], new Set(['1', '2']));

  it('requests the translation array as a strict schema property', () => {
    expect(SUMMARY_SCHEMA.required).toContain('quote_translations');
    expect(SUMMARY_SCHEMA.properties).toMatchObject({ quote_translations: {
      type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'text'],
        properties: { id: { type: 'string' }, text: { type: 'string' } } },
    } });
  });

  it.each([undefined, null, 'not an array', { id: '1', text: '日本語' }])
  ('accepts the summary without translations for %j', value => {
    expect(read(value)).toEqual({ ...base, hook: null, quote_translations: [] });
  });

  it.each([
    { id: 'other', text: '対象外' }, { id: '2', text: 'English' }, { id: '2', text: ' \r\n ' },
    { id: '2', text: 123 }, { id: '2', text: '\u0000訳' }, { id: '2', text: '\t訳' },
    { id: '2', text: '訳\u007f' }, { id: '2', text: '訳\u0085' },
    { id: '2', text: '日' + '😀'.repeat(2000) }, 'string element', null, [],
  ])('discards only the invalid translation (%#)', value => {
    expect(read([value, valid])).toEqual({ ...base, hook: null, quote_translations: [valid] });
  });

  it('preserves line breaks, accepts 2,000 code points and keeps the first valid entry for each id', () => {
    const atLimit = { id: '2', text: '日' + '😀'.repeat(1999) };
    expect(read([{ id: '1', text: 'English' }, valid, { id: '1', text: '重複' }, atLimit]).quote_translations)
      .toEqual([valid, atLimit]);
  });
});
