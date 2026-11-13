import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { consumeJobs, enqueueThumbnails } from '../src/server/jobs';
import { delivery, mockQueue } from './queue-mock';
import type { Bindings } from '../src/server/types';

describe('thumbnail backfill', () => {
  it('schedules once and attempts each item at most once, including on failure', async () => {
    const jobs = mockQueue(), bindings = { ...env, JOBS: jobs } as unknown as Bindings;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,fetch_status,content_text,title_summary) VALUES('a','https://example.com/a','https://example.com/a','web','web',1,'done','本文','タイトル')").run();
    expect(await enqueueThumbnails(bindings, 100)).toBe(1);
    expect(await enqueueThumbnails(bindings, 200)).toBe(0);
    const before = await env.DB.prepare('SELECT * FROM items WHERE id=?').bind('a').first();
    const fetcher = vi.fn().mockRejectedValue(new Error('offline'));
    const first = delivery({type:'thumbnail',itemId:'a'}), duplicate = delivery({type:'thumbnail',itemId:'a'});
    await consumeJobs(first.batch, bindings, fetcher); await consumeJobs(duplicate.batch, bindings, fetcher);
    expect(first.message.ack).toHaveBeenCalled(); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare('SELECT * FROM items WHERE id=?').bind('a').first()).toEqual(before);
    expect(await enqueueThumbnails(bindings, 300)).toBe(0);
  });
  it('stores the image after a successful head fetch without changing other fields', async () => {
    const bindings = { ...env, JOBS: mockQueue() } as unknown as Bindings;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,fetch_status,content_text,title_summary) VALUES('a','https://example.com/a','https://example.com/a','web','web',1,'done','本文','タイトル')").run();
    await enqueueThumbnails(bindings, 100);
    const before = await env.DB.prepare('SELECT * FROM items WHERE id=?').bind('a').first<Record<string, unknown>>();
    const fetcher = vi.fn().mockResolvedValue(new Response('<head><meta property="og:image" content="/img.png"></head><body>unchanged</body>', {headers:{'Content-Type':'text/html'}}));
    const job = delivery({type:'thumbnail',itemId:'a'});
    await consumeJobs(job.batch, bindings, fetcher); await consumeJobs(delivery(job.message.body).batch, bindings, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare('SELECT * FROM items WHERE id=?').bind('a').first()).toEqual({ ...before, thumbnail_url:'https://example.com/img.png' });
  });
  it('releases the schedule marker if sendBatch fails', async () => {
    const jobs = mockQueue(); jobs.sendBatch.mockRejectedValueOnce(new Error('offline'));
    const bindings = { ...env, JOBS: jobs } as unknown as Bindings;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at,fetch_status) VALUES('a','https://example.com/a','https://example.com/a','web','web',1,'done')").run();
    expect(await enqueueThumbnails(bindings, 100)).toBe(0);
    expect(await env.DB.prepare('SELECT thumbnail_checked_at FROM items WHERE id=?').bind('a').first('thumbnail_checked_at')).toBeNull();
    expect(await enqueueThumbnails(bindings, 200)).toBe(1);
  });
});
