import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fragment, isValidElement, type VNode } from 'preact';
import { api, ApiError, type Item } from '../src/client/api';
import { Detail, itemErrorMessage, mergeItemResponse, mergedIntoId } from '../src/client/detail';
import { changeClock } from '../src/client/reads';
import { strings as s } from '../src/client/strings';

const hooks = vi.hoisted(() => ({ first: true, item: null as Item | null }));
vi.mock('preact/hooks', async importOriginal => ({
  ...await importOriginal<typeof import('preact/hooks')>(),
  useState(initial: unknown) {
    const value = hooks.first ? hooks.item : initial;
    hooks.first = false;
    return [value, () => {}];
  },
  useRef: (current: unknown) => ({ current }),
  useEffect: () => {},
  useLayoutEffect: () => {},
}));

describe('detail processing errors', () => {
  it('preserves all known fetch and AI messages', () => {
    for (const [code, message] of Object.entries(s.fetchErrors)) expect(itemErrorMessage(code, 'fetch')).toBe(message);
    for (const [code, message] of Object.entries(s.errors)) expect(itemErrorMessage(code, 'ai')).toBe(message);
  });
  it.each(['future_error_code', 'toString', '__proto__'])('uses generic copy instead of exposing unknown code %s', code => {
    expect(itemErrorMessage(code, 'fetch')).toBe(s.fetchErrorFallback);
    expect(itemErrorMessage(code, 'ai')).toBe(s.aiErrorFallback);
  });
  it('does not add a processing note without an error code', () => {
    for (const code of [null, undefined, '']) {
      expect(itemErrorMessage(code, 'fetch')).toBe('');
      expect(itemErrorMessage(code, 'ai')).toBe('');
    }
  });
});
describe('detail response merging', () => {
  const local = { id: 'a', read_at: 10, archived_at: 123, favorited_at: 2_000, title_summary: 'before' };
  const late = { id: 'a', read_at: null, favorited_at: null, title_summary: 'after' };
  it('keeps local read/favorite timestamps when a GET started before the change lands late', () => {
    const merged = mergeItemResponse(late, local, 0, 1);
    expect(merged).toEqual({ ...late, read_at: 10, archived_at: 123, favorited_at: 2_000 });
    expect(merged.title_summary).toBe('after');
  });
  it('uses the response when no change happened or it belongs to another item', () => {
    expect(mergeItemResponse(late, local, 1, 1)).toBe(late);
    expect(mergeItemResponse(late, { ...local, id: 'b' }, 0, 1)).toBe(late);
    expect(mergeItemResponse(late, null, 0, 1)).toBe(late);
  });
});
describe('detail mutation ordering', () => {
  it('keeps the star when a GET that started during the PUT lands late', () => {
    const clock = changeClock();
    clock.begin(); // PUT starts
    const startedAt = clock.value; // a reload GET starts while the PUT is in flight
    clock.commit(); // PUT succeeds and its result is applied locally
    const local = { id: 'a', read_at: null, favorited_at: 2_000 };
    const lateGet = { id: 'a', read_at: null, favorited_at: null };
    expect(mergeItemResponse(lateGet, local, startedAt, clock.value).favorited_at).toBe(2_000);
  });
  it('keeps the unread state when a GET that started during mark-unread lands late', () => {
    const clock = changeClock();
    clock.begin();
    const startedAt = clock.value;
    clock.commit();
    const local = { id: 'a', read_at: null, favorited_at: 2_000 };
    const lateGet = { id: 'a', read_at: 500, favorited_at: 2_000 };
    expect(mergeItemResponse(lateGet, local, startedAt, clock.value).read_at).toBeNull();
  });
  it('accepts a GET that started after the mutation succeeded', () => {
    const clock = changeClock();
    clock.begin(); clock.commit();
    const startedAt = clock.value;
    const response = { id: 'a', read_at: null, favorited_at: null };
    expect(mergeItemResponse(response, { id: 'a', read_at: 10, favorited_at: 2_000 }, startedAt, clock.value)).toBe(response);
  });
});
describe('merged item redirects', () => {
  afterEach(() => vi.restoreAllMocks());
  it('carries merged_into from a 404 response into ApiError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'not_found', merged_into: 'keeper' }, { status: 404 }));
    await expect(api('/api/items/gone')).rejects.toMatchObject({ code: 'not_found', status: 404, mergedInto: 'keeper' });
  });
  it('ignores malformed merged_into values', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'not_found', merged_into: 42 }, { status: 404 }));
    await expect(api('/api/items/gone')).rejects.toMatchObject({ mergedInto: undefined });
  });
  it('extracts only the survivor id from API errors', () => {
    expect(mergedIntoId(new ApiError('not_found', 404, undefined, 'keeper'))).toBe('keeper');
    expect(mergedIntoId(new ApiError('not_found', 404))).toBeNull();
    expect(mergedIntoId(new Error('network'))).toBeNull();
  });
});

describe('detail quote translations', () => {
  const original = 'Text <em>example</em>\nSecond line';
  const translated = '訳文 <b>日本語</b>\n二行目';
  const quote = { post_id: '1', text: original, url: 'https://x.com/a/status/1', author: { name: 'A', screen_name: 'a' } };
  const summary = { points: ['要点'], summary: '要約' };
  type Element = VNode<{ children?: unknown; href?: string; open?: boolean }>;

  function nodes(value: unknown): Element[] {
    if (Array.isArray(value)) return value.flatMap(nodes);
    if (!isValidElement(value)) return [];
    const children = nodes(value.props.children);
    return value.type === Fragment ? children : [value as Element, ...children];
  }

  function renderQuotes(detail_summary: Item['detail_summary']) {
    hooks.first = true;
    hooks.item = { id: 'x', url: quote.url, canonical_url: quote.url, kind: 'x', status: 'done', fetch_status: 'done',
      tags: [], lists: [], addenda: [], quoted_content: [quote], linked_content: [], created_at: 1, detail_summary,
      error: null, fetch_error: null, title_summary: null, source_title: null, author: null, content_text: null,
      thread_partial: false, published_at: null, tags_manual: false, lists_manual: false,
      read_at: null, favorited_at: null, archived_at: null, addenda_watermark: null };
    vi.stubGlobal('navigator', { userAgent: 'test' });
    const noop = () => {};
    return nodes(Detail({ id: 'x', back: noop, navigate: noop, changed: noop, removed: noop, revision: 0, lists: [], patched: noop }))
      .find(node => node.type === 'blockquote')!;
  }
  afterEach(() => { hooks.item = null; vi.unstubAllGlobals(); });

  it('shows the matching translation and label, with the original inside closed details and the source link last', () => {
    const block = renderQuotes({ ...summary, quote_translations: [{ id: 'other', text: '別の訳' }, { id: '1', text: translated }] });
    const rendered = nodes(block.props.children);
    const paragraphs = rendered.filter(element => element.type === 'p');
    expect(paragraphs.map(element => element.props.children)).toEqual([translated, original]);
    expect(rendered.find(element => element.type === 'small')?.props.children).toBe('AI による日本語訳');
    const details = rendered.find(element => element.type === 'details')!;
    expect(details.props.open).toBeFalsy();
    expect(nodes(details.props.children).map(element => [element.type, element.props.children]))
      .toEqual([['summary', '原文を表示'], ['p', original]]);
    expect(rendered.at(-1)).toMatchObject({ type: 'a', props: { href: quote.url } });
    expect(rendered.map(element => element.type)).toEqual(['strong', 'p', 'small', 'details', 'summary', 'p', 'a']);
    for (const element of rendered) expect(element.props).not.toHaveProperty('dangerouslySetInnerHTML');
  });

  it.each([summary, { ...summary, quote_translations: [{ id: 'other', text: '別の訳' }] }, null])
  ('shows only the original and link when no matching translation exists (%j)', detail_summary => {
    const rendered = nodes(renderQuotes(detail_summary).props.children);
    expect(rendered.map(element => element.type)).toEqual(['strong', 'p', 'a']);
    expect(rendered[1].props.children).toBe(original);
    expect(rendered[2].props.href).toBe(quote.url);
  });
});
