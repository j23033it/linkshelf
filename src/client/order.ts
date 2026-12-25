export type ItemOrder = 'newest' | 'oldest';
const storageKey = 'linkshelf.itemOrder';

export function readOrder(storage?: Pick<Storage, 'getItem'>): ItemOrder {
  try { return (storage ?? localStorage).getItem(storageKey) === 'oldest' ? 'oldest' : 'newest'; }
  catch { return 'newest'; }
}
export function writeOrder(order: ItemOrder, storage?: Pick<Storage, 'setItem'>) {
  try { (storage ?? localStorage).setItem(storageKey, order); }
  catch { /* Keep the in-memory selection when storage is unavailable. */ }
}
export function browseKey(url: string, order: ItemOrder) {
  return order + ':' + url;
}
export function itemParams(failed: boolean, order: ItemOrder) {
  return new URLSearchParams(failed ? { status: 'failed' } : { order });
}
