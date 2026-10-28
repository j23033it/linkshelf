import { describe, expect, it, vi } from 'vitest';
import { autoReadOnce, isStale, latestRead, markReadOnce, onVisible } from '../src/client/reads';
import { expireFiltered, type BrowseCache } from '../src/client/browse';
import { collectExport, type ExportPage } from '../src/client/export';

describe('replaceable library reads', () => {
  it('always starts a new read during a slow initial read and ignores its late result', async () => {
    const state = vi.fn(), apply = vi.fn(), reader = latestRead(state);
    let finish!: (value: string) => void;
    const old = reader.run(() => new Promise<string>(resolve => { finish = resolve; }), apply);
    reader.cancel(); // effect cleanup after saving a URL
    await reader.run(async () => 'saved item', apply);
    finish('old snapshot'); await old;
    expect(apply.mock.calls).toEqual([['saved item']]);
    expect(state.mock.calls).toEqual([[true], [true], [false]]);
  });
  it('ignores stale failures and recovers from a failed metadata read', async () => {
    const state = vi.fn(), apply = vi.fn(), reader = latestRead(state);
    let fail!: (reason: Error) => void;
    const old = reader.run(() => new Promise<never>((_, reject) => { fail = reject; }), apply);
    await reader.run(async () => { throw new Error('tags failed'); }, apply);
    await reader.run(async () => ['tags', 'lists'], apply);
    fail(new Error('old')); await old;
    expect(apply).toHaveBeenCalledExactlyOnceWith(['tags', 'lists']);
    expect(state.mock.calls.at(-1)).toEqual([false]);
  });
  it('keeps fresh cached data for 60 seconds, then requires a read on reopening', () => {
    expect(isStale(1000, 60_999)).toBe(false);
    expect(isStale(1000, 61_000)).toBe(true);
  });
  it('refreshes once per return from hidden with no polling or duplicate visible events', () => {
    const target = Object.assign(new EventTarget(), { hidden: false }), refresh = vi.fn();
    const remove = onVisible(target, refresh);
    target.dispatchEvent(new Event('visibilitychange')); expect(refresh).not.toHaveBeenCalled();
    target.hidden = true; target.dispatchEvent(new Event('visibilitychange'));
    target.hidden = false; target.dispatchEvent(new Event('visibilitychange')); target.dispatchEvent(new Event('visibilitychange'));
    expect(refresh).toHaveBeenCalledTimes(1);
    remove(); target.hidden = true; target.dispatchEvent(new Event('visibilitychange')); target.hidden = false; target.dispatchEvent(new Event('visibilitychange'));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
describe('detail read marker', () => {
  it('sends once per item, including after mark-unread in the same view', async () => {
    const send = vi.fn(async (_id: string) => undefined), mark = markReadOnce(send);
    expect(mark('a')).toBe(true); expect(mark('a')).toBe(false); expect(mark('b')).toBe(true);
    expect(send.mock.calls).toEqual([['a'], ['b']]);
  });
  it('ignores a failed send without unhandled rejection', async () => {
    const send = vi.fn(async () => { throw new Error('offline'); }), mark = markReadOnce(send);
    expect(mark('a')).toBe(true); expect(mark('a')).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
describe('first-load auto-read', () => {
  it('does not POST when the first response is already read, even after mark-unread', () => {
    const send = vi.fn(async (_id: string) => undefined), auto = autoReadOnce(send);
    expect(auto.firstLoad('a', 1_000)).toBe(false); // migrated item opens as read
    expect(auto.firstLoad('a', null)).toBe(false); // mark-unread or revision reload
    expect(send).not.toHaveBeenCalled();
  });
  it('sends once when the first response is unread and never again', () => {
    const send = vi.fn(async (_id: string) => undefined), auto = autoReadOnce(send);
    expect(auto.firstLoad('a', null)).toBe(true);
    expect(auto.firstLoad('a', null)).toBe(false);
    expect(send.mock.calls).toEqual([['a']]);
  });
  it('lets mark-unread wait for the pending automatic POST before DELETE', async () => {
    let finish!: () => void;
    const events: string[] = [], send = vi.fn((_id: string) => new Promise<void>(resolve => { finish = () => { events.push('post'); resolve(); }; }));
    const auto = autoReadOnce(send);
    expect(auto.firstLoad('a', null)).toBe(true);
    const unread = (async () => { await auto.wait(); events.push('delete'); })();
    await Promise.resolve();
    expect(events).toEqual([]);
    finish(); await unread;
    expect(events).toEqual(['post', 'delete']);
  });
  it('releases the wait when the automatic POST fails', async () => {
    let fail!: () => void;
    const send = vi.fn(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); }));
    const auto = autoReadOnce(send);
    expect(auto.firstLoad('a', null)).toBe(true);
    const unread = (async () => { await auto.wait(); return 'deleted'; })();
    fail();
    await expect(unread).resolves.toBe('deleted');
  });
});
describe('filtered list cache expiry', () => {
  it('expires only cached filter views so reopening re-fetches', () => {
    const page = { items: [], next_cursor: null, scroll: 0, updatedAt: 1_000 };
    const cache: BrowseCache = new Map([
      ['/?filter=favorites', { ...page }], ['/?filter=unread', { ...page }],
      ['/', { ...page }], ['/tags/foo', { ...page }],
    ]);
    expireFiltered(cache);
    expect(cache.get('/?filter=favorites')!.updatedAt).toBe(0);
    expect(cache.get('/?filter=unread')!.updatedAt).toBe(0);
    expect(isStale(cache.get('/?filter=favorites')!.updatedAt, 60_000)).toBe(true);
    expect(cache.get('/')!.updatedAt).toBe(1_000);
    expect(cache.get('/tags/foo')!.updatedAt).toBe(1_000);
  });
});
describe('browser export assembly', () => {
  it('sequentially collects 1307 items into the existing single-file schema', async () => {
    let calls = 0, active = 0;
    const data = await collectExport(async path => {
      expect(active++).toBe(0);
      const page = calls++, start = page * 200;
      expect(path).toBe(page ? '/api/export?cursor=' + page : '/api/export');
      await Promise.resolve(); active--;
      return { version: 1, exported_at: 100, ...(page ? {} : { tags: [], lists: [] }),
        items: Array.from({ length: Math.min(200, 1307 - start) }, (_, n) => ({ id: start + n })), next_cursor: start + 200 < 1307 ? String(page + 1) : null };
    });
    expect(calls).toBe(7); expect(data.items).toHaveLength(1307);
    expect(new Set(data.items.map(item => (item as { id: number }).id)).size).toBe(1307);
    expect(Object.keys(data).sort()).toEqual(['exported_at', 'items', 'lists', 'tags', 'version']);
  });
  it('stops on a failed page or repeated cursor without retrying or downloading partial data', async () => {
    const page: ExportPage = { version: 1, exported_at: 1, items: [], tags: [], lists: [], next_cursor: 'loop' };
    const repeated = vi.fn(async () => page);
    await expect(collectExport(repeated)).rejects.toThrow('repeated_export_cursor'); expect(repeated).toHaveBeenCalledTimes(2);
    const failed = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(new Error('offline'));
    await expect(collectExport(failed)).rejects.toThrow('offline'); expect(failed).toHaveBeenCalledTimes(2);
  });
});
