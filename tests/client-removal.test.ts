import { describe, expect, it } from 'vitest';
import { hasDetailIn, libraryNeedsFetch, mergePage, paneHidden, removeItems, scrollToRestore, storeBrowse, withoutRemoved, type BrowseCache, type ItemOverlay } from '../src/client/browse';
import { FRESH_FOR } from '../src/client/reads';
import type { CardItem } from '../src/client/api';

function card(id: string): CardItem {
  return { id, kind: 'web', title_summary: id, source_title: null, author: null,
    canonical_url: 'https://example.com/' + id, created_at: 1, status: 'done', error: null,
    fetch_status: 'done', fetch_error: null, read: false, favorite: false, archived: false, has_unread_addenda: false, tags: [] };
}
const cards = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => card('i' + (from + i)));
const ids = (items: CardItem[]) => items.map(item => item.id);

describe('local removal after deleting items', () => {
  it('drops the 45th of 60 loaded items, keeping cursor, scroll and freshness', () => {
    const cache: BrowseCache = new Map([['/', { items: cards(1, 60), next_cursor: 'c3', scroll: 4200, updatedAt: 500 }]]);
    const removed = new Set<string>();
    removeItems(cache, new Map(), removed, ['i45']);
    const entry = cache.get('/')!;
    expect(entry.items).toHaveLength(59);
    expect(ids(entry.items)).not.toContain('i45');
    expect(entry).toMatchObject({ next_cursor: 'c3', scroll: 4200, updatedAt: 500 });
    expect(withoutRemoved(cards(1, 60), removed)).toHaveLength(59);
  });
  it('removes the ids from every cached view and the overlay', () => {
    const cache: BrowseCache = new Map(['/', '/tags/x', '/?filter=unread'].map(url => [url, { items: cards(1, 3), next_cursor: null, scroll: 0, updatedAt: 1 }]));
    const overlay: ItemOverlay = new Map([['i2', { read: true }], ['i3', { favorite: true }]]);
    removeItems(cache, overlay, new Set(), ['i2']);
    for (const entry of cache.values()) expect(ids(entry.items)).toEqual(['i1', 'i3']);
    expect([...overlay.keys()]).toEqual(['i3']);
  });
  it('hides deleted ids from responses of requests started before the delete', () => {
    const removed = new Set(['i2', 'i22']);
    expect(ids(mergePage(cards(30, 31), cards(1, 3), null, removed))).toEqual(['i1', 'i3']);
    const appended = mergePage(cards(1, 3), cards(3, 4).concat(card('i22')), 'cursor', removed);
    expect(ids(appended)).toEqual(['i1', 'i3', 'i4']);
  });
  it('does not put a deleted item back into the cache when a view unmounts', () => {
    const cache: BrowseCache = new Map(), removed = new Set(['i1']);
    storeBrowse(cache, '/', { items: withoutRemoved(cards(1, 2), removed), next: null, scroll: 7 }, 1, false);
    expect(ids(cache.get('/')!.items)).toEqual(['i2']);
  });
  it('closes only a detail whose item was deleted', () => {
    expect(hasDetailIn('/items/a', ['a', 'b'])).toBe(true);
    expect(hasDetailIn('/items/a?x=1', ['a'])).toBe(true);
    expect(hasDetailIn('/items/c', ['a', 'b'])).toBe(false);
    expect(hasDetailIn('/lists/a', ['a'])).toBe(false);
  });
});

describe('shared library refetch', () => {
  const shared = { revision: 3, meta: 0 };
  it('refetches once for a metadata-only change', () => {
    expect(libraryNeedsFetch(shared, 3, 1, 1_000, 1_001)).toBe(true);
    expect(libraryNeedsFetch({ revision: 3, meta: 1 }, 3, 1, 1_001, 1_002)).toBe(false);
  });
  it('keeps the revision and staleness triggers', () => {
    expect(libraryNeedsFetch(shared, 4, 0, 1_000, 1_001)).toBe(true);
    expect(libraryNeedsFetch(shared, 3, 0, 1_000, 1_000 + FRESH_FOR)).toBe(true);
    expect(libraryNeedsFetch(shared, 3, 0, 1_000, 1_001)).toBe(false);
  });
});

describe('list scroll position', () => {
  it('ignores a hidden pane, whose scrollTop reads as 0', () => {
    expect(paneHidden({ clientHeight: 0, offsetParent: {} as Element })).toBe(true);
    expect(paneHidden({ clientHeight: 600, offsetParent: null })).toBe(true);
    expect(paneHidden({ clientHeight: 600, offsetParent: {} as Element })).toBe(false);
  });
  it('restores only when the detail closes and the position moved', () => {
    expect(scrollToRestore('a', null, 0, 4200)).toBe(4200);
    expect(scrollToRestore('a', null, 4200, 4200)).toBeNull();
    expect(scrollToRestore(null, 'a', 0, 4200)).toBeNull();
    expect(scrollToRestore('a', 'b', 0, 4200)).toBeNull();
    expect(scrollToRestore(null, null, 0, 4200)).toBeNull();
  });
});
