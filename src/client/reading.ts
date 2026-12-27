import type { ItemOrder } from './order';

type Position = { id: string; created_at: number };
type Page<T> = { items: T[]; next_cursor: string | null };

function compare(a: Position, b: Position, order: ItemOrder) {
  const diff = a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return order === 'oldest' ? diff : -diff;
}

export async function refreshPages<T extends Position>(last: T | undefined, order: ItemOrder,
  fetchPage: (cursor: string | null) => Promise<Page<T>>, current: () => boolean) {
  const items: T[] = [], seen = new Set<string>();
  let cursor: string | null = null;
  for (let n = 0; n < 10; n++) {
    const page: Page<T> = await fetchPage(cursor);
    if (!current()) return null;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    cursor = page.next_cursor;
    const end = page.items.at(-1);
    if (!cursor || !last || (end && compare(end, last, order) >= 0)) break;
  }
  return { items, next_cursor: cursor };
}

// The saved sort key is also an insertion point after auto-read removes the row.
export function neighbours(items: Position[], selected: string, previous: Position[], order: ItemOrder) {
  const index = items.findIndex(item => item.id === selected);
  if (index >= 0) return { before: items[index - 1]?.id, after: items[index + 1]?.id };
  const pivot = previous.find(item => item.id === selected);
  if (!pivot) return null;
  return {
    before: [...items].reverse().find(item => compare(item, pivot, order) < 0)?.id,
    after: items.find(item => compare(item, pivot, order) > 0)?.id,
  };
}

export function survivingAnchor(ids: string[], index: number, remaining: Set<string>) {
  return ids.slice(index).find(id => remaining.has(id)) ?? ids.slice(0, index).reverse().find(id => remaining.has(id));
}

export type Navigation = { id: string; hasNext?: boolean; disabled: boolean; move: (step: 1 | -1) => void };
