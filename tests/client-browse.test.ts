import { describe, expect, it } from 'vitest';
import { readOrder, writeOrder, browseKey, itemParams } from '../src/client/order';

import { archiveNeedsRefetch, expireArchived, dayLabel, cardTags, overlayItems, reconcileOverlay, overlayNeedsRefetch, recordPatch, storeBrowse, type BrowseCache, type ItemOverlay } from '../src/client/browse';
import { isStale } from '../src/client/reads';
import type { CardItem } from '../src/client/api';

it('keeps order local and tolerates unavailable storage', () => {
  let value = 'invalid';
  const storage = { getItem: () => value, setItem: (_: string, v: string) => { value = v; } };
  expect(readOrder(storage)).toBe('newest');
  writeOrder('oldest', storage);
  expect(readOrder(storage)).toBe('oldest');
  const fail = () => { throw Error(); };
  expect(readOrder({ getItem: fail })).toBe('newest');
  expect(() => writeOrder('oldest', { setItem: fail })).not.toThrow();
  expect(browseKey('/', 'oldest')).not.toBe(browseKey('/', 'newest'));
  expect(itemParams(true, 'oldest').toString()).toBe('status=failed');
  expect(itemParams(false, 'oldest').get('order')).toBe('oldest');
});

function card(id: string): CardItem {
  return { id, kind: 'web', title_summary: id, source_title: null, author: null,
    canonical_url: 'https://example.com/' + id, created_at: 1, status: 'done', error: null,
    fetch_status: 'done', fetch_error: null, read: false, favorite: false, archived: false, has_unread_addenda: false, tags: [] };
}
const page = (items: CardItem[]) => ({ items, next: null, scroll: 0 });
const entry = (items: CardItem[], updatedAt: number) => ({ items, next_cursor: null, scroll: 0, updatedAt });

describe('session item overlay', () => {
  it('keeps the newly favorited card when a list response from before the change arrives late', () => {
    const overlay: ItemOverlay = new Map();
    recordPatch(overlay, { id: 'a', values: { favorite: true } });
    // A list request started before the change; its response replaces items.
    const late = [card('a')];
    expect(overlayItems(late, overlay)[0].favorite).toBe(true);
    expect(late[0].favorite).toBe(false);
  });
  it('merges read and favorite per field and lets a later detail result replace them', () => {
    const overlay: ItemOverlay = new Map();
    recordPatch(overlay, { id: 'a', values: { favorite: true } });
    recordPatch(overlay, { id: 'a', values: { read: true } });
    expect(overlayItems([card('a')], overlay)[0]).toMatchObject({ favorite: true, read: true });
    recordPatch(overlay, { id: 'a', values: { favorite: false } });
    expect(overlayItems([card('a')], overlay)[0]).toMatchObject({ favorite: false, read: true });
    expect(overlayItems([card('b')], overlay)[0].favorite).toBe(false);
  });
});

describe('filtered view invalidation on unmount', () => {
  it('stores a first-mounted filtered view as stale after an overlay change', () => {
    const cache: BrowseCache = new Map(), now = Date.now();
    const invalidated = overlayNeedsRefetch(0, 1, true);
    expect(invalidated).toBe(true);
    storeBrowse(cache, '/?filter=favorites', page([card('a')]), now, invalidated);
    expect(cache.get('/?filter=favorites')!.updatedAt).toBe(0);
    expect(isStale(cache.get('/?filter=favorites')!.updatedAt, now)).toBe(true);
  });
  it('does not invalidate unfiltered views or mounts with no overlay change', () => {
    const cache: BrowseCache = new Map();
    expect(overlayNeedsRefetch(0, 1, false)).toBe(false);
    expect(overlayNeedsRefetch(1, 1, true)).toBe(false);
    storeBrowse(cache, '/', page([card('a')]), 1_000, overlayNeedsRefetch(0, 1, false));
    expect(cache.get('/')!.updatedAt).toBe(1_000);
  });
  it('keeps a view expired by expireFiltered stale while unmounting', () => {
    const cache: BrowseCache = new Map([['/?filter=unread', entry([], 0)]]);
    storeBrowse(cache, '/?filter=unread', page([card('a')]), 2_000, false);
    expect(cache.get('/?filter=unread')!.updatedAt).toBe(0);
  });
});

it('keeps the cleared addendum badge when a stale list arrives', () => {
  const overlay: ItemOverlay = new Map();
  recordPatch(overlay, { id:'a', values:{read:true, has_unread_addenda:false} });
  expect(overlayItems([{...card('a'), has_unread_addenda:true}], overlay)[0]).toMatchObject({read:true, has_unread_addenda:false});
});

it('keeps patches across stale responses and expires them for later responses', () => {
  const overlay: ItemOverlay = new Map(), before = new Map(overlay);
  recordPatch(overlay, {id:'a', values:{read:true,has_unread_addenda:false}});
  const newer = {...card('a'),has_unread_addenda:true};
  reconcileOverlay(overlay,before,[newer]);
  expect(overlayItems([newer],overlay)[0].has_unread_addenda).toBe(false);
  const after = new Map(overlay); reconcileOverlay(overlay,after,[newer]);
  expect(overlayItems([newer],overlay)[0].has_unread_addenda).toBe(true);
});

it('does not expire an optimistic read while its POST is in flight', () => {
  const overlay: ItemOverlay = new Map();
  recordPatch(overlay,{id:'a',values:{read:true,has_unread_addenda:false},pending:true});
  const before = new Map(overlay), server = {...card('a'),has_unread_addenda:true};
  reconcileOverlay(overlay,before,[server]);
  expect(overlayItems([server],overlay)[0].has_unread_addenda).toBe(false);
  recordPatch(overlay,{id:'a',values:{},pending:false});
  reconcileOverlay(overlay,before,[server]);
  expect(overlayItems([server],overlay)[0].has_unread_addenda).toBe(false);
  reconcileOverlay(overlay,new Map(overlay),[server]);
  expect(overlayItems([server],overlay)[0].has_unread_addenda).toBe(true);
});


it('formats local day headings and sorts up to two tags by count', () => {
  const now = new Date(2026, 10, 11, 12);
  expect(dayLabel(new Date(2026, 10, 11).getTime(), now)).toBe('今日');
  expect(dayLabel(new Date(2026, 10, 10).getTime(), now)).toBe('昨日');
  expect(dayLabel(new Date(2026, 10, 9).getTime(), now)).toContain('11月9日');
  expect(dayLabel(new Date(2025, 9, 3).getTime(), now)).toContain('2025年');
  const item = { ...card('a'), tags: [{id:'a',name:'A'}, {id:'b',name:'B'}, {id:'c',name:'C'}] };
  expect(cardTags(item, [{id:'a',name:'A',count:3},{id:'b',name:'B',count:1}]).map(tag => tag.name)).toEqual(['B','A']);
});

it('ignores an older off-page restoration when another item is archived', () => {
  const overlay: ItemOverlay = new Map();
  const restored = { seq: 1, id: 'old', archived: false };
  const archived = { seq: 2, id: 'current', archived: true };
  for (const event of [restored, archived]) {
    recordPatch(overlay, { id: event.id, values: { archived: event.archived } });
  }
  const items = overlayItems([card('current')], overlay);
  expect(overlay.get('old')?.archived).toBe(false);
  expect(archiveNeedsRefetch(restored, items)).toBe(true);
  expect(archiveNeedsRefetch(restored, [card('old')])).toBe(false);
  expect(archiveNeedsRefetch(archived, items)).toBe(false);
  expect(archiveNeedsRefetch(archived, [])).toBe(false);
});

it('expires both home orders and overlays archive and undo', () => {
  const cache: BrowseCache = new Map(), overlay: ItemOverlay = new Map();
  for (const key of ['oldest:/', 'newest:/?filter=unread', 'newest:/?filter=favorites', '/tags/a'])
    cache.set(key, { items: [], scroll: 0, updatedAt: 8, next_cursor: null });
  expireArchived(cache);
  expect([...cache.values()].map(page => page.updatedAt)).toEqual([0, 0, 8, 8]);
  for (const archived of [true, false]) {
    recordPatch(overlay, { id: 'a', values: { archived } });
    expect(overlayItems([card('a')], overlay)[0].archived).toBe(archived);
  }
});

it('keeps the archived state in the cached page after another view clears the overlay', () => {
  const cache: BrowseCache = new Map(), overlay: ItemOverlay = new Map();
  recordPatch(overlay, { id: 'a', values: { archived: true } });
  storeBrowse(cache, '/', page([card('a')]), 1000, true, overlay);
  overlay.clear();
  expect(overlayItems(cache.get('/')!.items, overlay)[0].archived).toBe(true);
});
