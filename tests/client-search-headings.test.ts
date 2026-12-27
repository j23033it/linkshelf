import { browseKey } from '../src/client/order';
import { afterEach, expect, it, vi } from 'vitest';
import { isValidElement, type VNode } from 'preact';
import type { CardItem } from '../src/client/api';

const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
vi.mock('preact/hooks', () => ({
  useState(initial: unknown) {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [hooks.values[index], (value: unknown) => {
      hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value;
    }];
  },
  useRef(initial: unknown) {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = { current: initial };
    return hooks.values[index];
  },
  useEffect: () => {},
  useLayoutEffect: () => {},
}));
vi.mock('../src/client/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/client/api')>(),
  api: vi.fn(),
  useRead: () => ({ busy: false, error: '', cancel: () => {}, run: async (request: () => Promise<unknown>, done: (page: unknown) => void) => done(await request()) }),
}));

import { Browse, ItemCard, dayLabel } from '../src/client/browse';
import { api } from '../src/client/api';
import { strings as s } from '../src/client/strings';

function card(id: string, created_at: number): CardItem {
  return { id, created_at, kind: 'web', title_summary: id, source_title: null, author: null,
    canonical_url: 'https://example.com/' + id, status: 'done', error: null, fetch_status: 'done',
    fetch_error: null, read: false, favorite: false, archived: false, has_unread_addenda: false, tags: [] };
}
type NodeProps = { children?: unknown; onClick?: () => void; item?: CardItem };
function nodes(value: unknown): VNode<NodeProps>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement(value)) return [];
  return [value as VNode<NodeProps>, ...nodes(value.props.children)];
}

afterEach(() => { hooks.values = []; hooks.index = 0; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('groups search results by day across page boundaries without dates on cards', async () => {
  vi.stubGlobal('location', { origin: 'https://example.com' });
  const today = new Date(2026, 10, 11, 12).getTime(), previousDay = new Date(2026, 10, 10, 12).getTime();
  const first = card('first', today), second = card('second', today - 1_000), third = card('third', previousDay);
  const url = '/search?q=test';
  const cache = new Map([[browseKey(url, 'newest'), { items: [first], next_cursor: 'next-page', scroll: 0, updatedAt: Date.now() }]]);
  vi.mocked(api).mockResolvedValueOnce({ items: [second, third], next_cursor: null });
  const noop = () => {};
  const render = () => {
    hooks.index = 0;
    return nodes(Browse({ url, order: 'newest', archive: () => {}, star: () => {}, busyIds: new Set<string>(), archiveRevision: 0, switching: null, notice: false, changeOrder: noop, selected: null, usage: null, navigate: noop, revision: 0, changed: noop,
      cache, tags: [], lists: [], metadataError: '', refreshing: false, refresh: noop, overlay: new Map(), overlayRevision: 0, removed: new Set(), itemsRemoved: noop, refreshCounts: noop }));
  };
  const before = render();
  expect(before.filter(node => node.type === 'h2').map(node => node.props.children)).toEqual([dayLabel(today)]);
  const loadMore = before.find(node => node.type === 'button' && node.props.onClick && node.props.children === s.loadMore);
  expect(loadMore).toBeDefined();
  loadMore!.props.onClick!();
  await vi.waitFor(() => expect(api).toHaveBeenCalledWith('/api/items?order=newest&q=test&cursor=next-page'));
  await vi.waitFor(() => expect(render().filter(node => node.type === ItemCard)).toHaveLength(3));
  const after = render();
  expect(after.filter(node => node.type === 'h2').map(node => node.props.children)).toEqual([dayLabel(today), dayLabel(previousDay)]);
  const cards = after.filter(node => node.type === ItemCard);
  expect(cards.map(node => node.props.item!.id)).toEqual(['first', 'second', 'third']);
  for (const vnode of cards) expect(nodes(ItemCard(vnode.props as unknown as Parameters<typeof ItemCard>[0])).some(node => node.type === 'time')).toBe(false);
});
