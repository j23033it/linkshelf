import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/client/api';
import { itemErrorMessage, mergeItemResponse, mergedIntoId } from '../src/client/detail';
import { changeClock } from '../src/client/reads';
import { strings as s } from '../src/client/strings';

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
  const local = { id: 'a', read_at: 10, favorited_at: 2_000, title_summary: 'before' };
  const late = { id: 'a', read_at: null, favorited_at: null, title_summary: 'after' };
  it('keeps local read/favorite timestamps when a GET started before the change lands late', () => {
    const merged = mergeItemResponse(late, local, 0, 1);
    expect(merged).toEqual({ ...late, read_at: 10, favorited_at: 2_000 });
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
