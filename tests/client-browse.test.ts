import { describe, expect, it } from 'vitest';
import { overlayItems, overlayNeedsRefetch, recordPatch, storeBrowse, type BrowseCache, type ItemOverlay } from '../src/client/browse';
import { isStale } from '../src/client/reads';
import type { CardItem } from '../src/client/api';

function card(id: string): CardItem {
  return { id, kind: 'web', title_summary: id, source_title: null, author: null,
    canonical_url: 'https://example.com/' + id, created_at: 1, status: 'done', error: null,
    fetch_status: 'done', fetch_error: null, read: false, favorite: false, tags: [] };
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
