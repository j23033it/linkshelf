import { expect, test } from 'vitest';
import { neighbours, refreshPages, survivingAnchor } from '../src/client/reading';
import { imageSize, imageUrls } from '../src/client/images';

const row = (id: string, created_at = 1) => ({ id, created_at });
const current = () => true;

test.each(['newest', 'oldest'] as const)('refresh reaches the old boundary in %s order, including ties', async order => {
  const pages = [row('first', 0), row('a'), row('b'), row('c'), row('last', 2)];
  if (order === 'newest') pages.reverse();
  let index = 0;
  const result = await refreshPages(row('b'), order, async cursor => {
    expect(cursor).toBe(index ? String(index) : null);
    return { items: [pages[index++]], next_cursor: String(index) };
  }, current);
  expect(result).toEqual({ items: pages.slice(0, 3), next_cursor: '3' });
});

test('refresh keeps the first copy but stops on the raw page boundary', async () => {
  const result = await refreshPages(row('z', 3), 'oldest', async cursor => {
    if (!cursor) return { items: [row('a'), row('b')], next_cursor: 'second' };
    expect(cursor).toBe('second');
    return { items: [row('c', 2), row('a', 4)], next_cursor: 'third' };
  }, current);
  expect(result).toEqual({ items: [row('a'), row('b'), row('c', 2)], next_cursor: 'third' });
});

test('refresh stops at the end or returns the tenth cursor', async () => {
  for (const limit of [2, 12]) {
    let count = 0;
    const result = await refreshPages(row('z'), 'oldest', async () => ({
      items: [row(String(++count))], next_cursor: count === limit ? null : String(count),
    }), current);
    expect(count).toBe(Math.min(limit, 10));
    expect(result?.next_cursor).toBe(limit === 2 ? null : '10');
  }
});

test('failed page cannot replace the old rows or cursor', async () => {
  const old = { items: [row('z')], next_cursor: 'old' };
  let result: { items: ReturnType<typeof row>[]; next_cursor: string | null } = old;
  await expect(refreshPages(old.items[0], 'oldest', async cursor => {
    if (cursor) throw Error('offline');
    return { items: [row('a')], next_cursor: 'second' };
  }, current).then(page => { if (page) result = page; })).rejects.toThrow('offline');
  expect(result).toBe(old);
});

test('superseded refresh stops after the in-flight request', async () => {
  let calls = 0;
  expect(await refreshPages(row('z'), 'oldest', async () => {
    calls++;
    return { items: [row('a')], next_cursor: 'next' };
  }, () => false)).toBeNull();
  expect(calls).toBe(1);
});

test('anchor prefers following survivors, then preceding', () => {
  const ids = ['a', 'b', 'c', 'd'];
  expect(survivingAnchor(ids, 1, new Set(['a', 'd']))).toBe('d');
  expect(survivingAnchor(ids, 2, new Set(['a', 'b']))).toBe('b');
});

test('navigation keeps the missing row’s position and skips missing neighbours', () => {
  const old = [...'abcde'].map(id => row(id));
  const around = (ids: string, id: string) => neighbours([...ids].map(value => row(value)), id, old, 'oldest');
  expect(around('abde', 'c')).toEqual({ before: 'b', after: 'd' });
  expect(around('ae', 'c')).toEqual({ before: 'a', after: 'e' });
  expect(around('be', 'a')).toEqual({ before: undefined, after: 'b' });
  expect(around('ab', 'e')).toEqual({ before: 'b', after: undefined });
  expect(around('ab', 'x')).toBeNull();
  expect(neighbours([row('d'), row('a')], 'c', old, 'newest')).toEqual({ before: 'd', after: 'a' });
});

test('only unique HTTPS images, resizing only X media', () => {
  const url = 'https://pbs.twimg.com/media/abc?format=jpg&name=orig';
  const other = 'https://example.org/media/abc?format=jpg';
  for (const value of [null, {}, undefined, url]) expect(imageUrls(value)).toEqual([]);
  expect(imageUrls([url, null, 1, {}, 'garbage', 'javascript:alert(1)', 'http://x.org', other, url])).toEqual([url, other]);
  for (const size of ['small', 'large'] as const) expect(imageSize(url, size)).toBe(url.replace('orig', size));
  for (const value of [other, url.replace('/media/', '/avatar/'), url.replace('.com', '.com.example')]) expect(imageSize(value, 'small')).toBe(value);
});
