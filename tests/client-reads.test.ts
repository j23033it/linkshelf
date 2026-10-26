import { describe, expect, it, vi } from 'vitest';
import { isStale, latestRead, onVisible } from '../src/client/reads';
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
