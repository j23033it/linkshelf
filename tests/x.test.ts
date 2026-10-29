import { describe, expect, it, vi } from 'vitest';
import { fetchX, MAX_ANCESTOR_CALLS, MAX_THREAD_CALLS, MAX_THREAD_POSTS } from '../src/server/content/x';
import { MAX_TEXT_LENGTH } from '../src/server/content/types';
import type { Fetcher } from '../src/server/content/http';
import fixture from './fixtures/fx-thread.json';
import long from './fixtures/fx-long.json';
import vx from './fixtures/vx-status.json';
import quoteFixture from './fixtures/fx-quote.json';
import imageFixture from './fixtures/fx-image.json';
import articleFixture from './fixtures/fx-article.json';
import vxArticle from './fixtures/vx-article.json';

const json = (value: unknown) => Response.json(value);
const post = (id: string, parent: string | null = null, handle = 'org', authorId = '1') => ({
  id, text: `Post ${id}`, author: { id: authorId, name: handle, screen_name: handle },
  created_timestamp: 1700000000 + Number(id), replying_to: parent ? { status: parent, screen_name: handle } : null,
  media: {},
});
const envelope = (status: unknown, thread: unknown[] | null = null) => ({ code: 200, status, thread });
describe('X retrieval and self-thread assembly', () => {
  it('merges overlapping thread windows, orders by reply links, excludes other authors and unrelated same-author posts', async () => {
    const one = post('1'), two = post('2', '1'), three = post('3', '2'), four = post('4', '3');
    const foreign = post('9', '3', 'other', '2');
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(two)))
      .mockResolvedValueOnce(json(envelope(two, [three, foreign, two, one, post('20')])))
      .mockResolvedValueOnce(json(envelope(three, [four, three, two])))
      .mockResolvedValueOnce(json(envelope(four, [four, three])));
    const result = await fetchX('2', fetcher);
    expect(result.postIds).toEqual(['1', '2', '3', '4']);
    expect(result.text).toBe('Post 1\n\nPost 2\n\nPost 3\n\nPost 4'); expect(result.sourceTitle).toBe('Post 1');
    expect(result.author).toBe('org (@org)'); expect(result.publishedAt).toBe(1700000001000); expect(result.threadPartial).toBe(false);
    expect(fetcher.mock.calls.map(call => String(call[0]))).toEqual([
      'https://api.fxtwitter.com/2/status/2', 'https://api.fxtwitter.com/2/thread/2',
      'https://api.fxtwitter.com/2/thread/3', 'https://api.fxtwitter.com/2/thread/4',
    ]);
  });
  it('does not join same-handle posts whose stable author IDs disagree, or replies to other people', async () => {
    const one = post('1'), two = post('2', '1', 'org', '2');
    const external = { ...post('3', '1'), replying_to: { status: '1', screen_name: 'someone_else' } };
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one)))
      .mockResolvedValueOnce(json(envelope(one, [one, two, external])));
    expect((await fetchX('1', fetcher)).postIds).toEqual(['1']);
    expect((await fetchX('1', vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one)))
      .mockResolvedValueOnce(json(envelope(one, [one, two, external]))))).threadPartial).toBe(false);
  });
  it('keeps a direct external reply and its quote, stopping upward at the external edge', async () => {
    const other = post('90', null, 'someone_else', '90');
    const p = { ...post('1', '90'), replying_to: { status: '90', screen_name: 'someone_else' }, quote: post('50') };
    for (const q of [null, post('2', '1')]) for (const inWindow of [true, false]) {
      const saved = q ?? p;
      const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(saved)))
        .mockResolvedValueOnce(json(envelope(saved, inWindow ? [other, p, ...(q ? [q] : [])] : [saved])))
        .mockResolvedValueOnce(json(envelope(p)));
      const result = await fetchX(saved.id, fetcher);
      expect(result.postIds).toEqual(q ? ['1', '2'] : ['1']);
      expect(result.text).toBe(q ? 'Post 1\n\nPost 2' : 'Post 1');
      expect(result.quotes[0].post_id).toBe('50'); expect(result.threadPartial).toBe(false);
      expect(fetcher.mock.calls.some(call => String(call[0]).endsWith('/status/90'))).toBe(false);
    }
  });
  it('can walk missing ancestors when saving in the middle and never follows an external author', async () => {
    const three = post('3', '2');
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(three)))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(json(envelope(post('2', '1'))))
      .mockResolvedValueOnce(json(envelope(post('1'))));
    const result = await fetchX('3', fetcher);
    expect(result.postIds).toEqual(['1', '2', '3']); expect(result.threadPartial).toBe(true);
    fetcher.mockReset().mockResolvedValueOnce(json(envelope(three)))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(json(envelope(post('2', null, 'other', '2'))));
    expect((await fetchX('3', fetcher)).postIds).toEqual(['3']);
  });
  it('bounds thread and ancestor requests, marking missing ancestors and growing tails partial', async () => {
    const fetcher = vi.fn<Fetcher>().mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      const number = Number(path.split('/').pop());
      if (path.includes('/thread/')) return json(envelope(post(String(number)), [post(String(number)), post(String(number + 1), String(number))]));
      return json(envelope(post(String(number))));
    });
    const growing = await fetchX('1', fetcher);
    expect(fetcher.mock.calls.filter(call => String(call[0]).includes('/thread/'))).toHaveLength(MAX_THREAD_CALLS);
    expect(growing.threadPartial).toBe(true);
    fetcher.mockReset().mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      const number = Number(path.split('/').pop());
      const current = post(String(number), String(number - 1));
      return json(envelope(current, path.includes('/thread/') ? [current] : null));
    });
    const ancestors = await fetchX('100', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2 + MAX_ANCESTOR_CALLS); expect(ancestors.threadPartial).toBe(true);
    expect(ancestors.postIds).toHaveLength(1 + MAX_ANCESTOR_CALLS);
  });
  it('keeps single verified posts complete but marks tombstones and failed thread calls partial', async () => {
    const one = post('1');
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one)))
      .mockResolvedValueOnce(json(envelope(one, [one])));
    expect((await fetchX('1', fetcher)).threadPartial).toBe(false);
    for (const response of [json(envelope(one, [{ type: 'tombstone', id: '2' }])), new Response(null, { status: 429 })]) {
      fetcher.mockReset().mockResolvedValueOnce(json(envelope(one))).mockResolvedValueOnce(response);
      expect((await fetchX('1', fetcher)).threadPartial).toBe(true);
    }
    const { replying_to: _reply, ...unknownReply } = one;
    fetcher.mockReset().mockResolvedValueOnce(json(envelope(unknownReply)))
      .mockResolvedValueOnce(json(envelope(unknownReply, [unknownReply])));
    expect((await fetchX('1', fetcher)).threadPartial).toBe(false);
    const missingReply = { ...one, replying_to: { screen_name: 'org' } };
    fetcher.mockReset().mockResolvedValueOnce(json(envelope(missingReply)))
      .mockResolvedValueOnce(json(envelope(missingReply, [missingReply])));
    expect((await fetchX('1', fetcher)).threadPartial).toBe(true);
  });
  it('bounds candidate posts and joined/quoted text while marking actual truncation partial', async () => {
    const one = post('1');
    const many = Array.from({ length: MAX_THREAD_POSTS + 10 }, (_, i) => post(String(i + 2), String(i + 1)));
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one)))
      .mockImplementation(async () => json(envelope(one, [one, ...many])));
    const result = await fetchX('1', fetcher);
    expect(result.postIds).toHaveLength(MAX_THREAD_POSTS); expect(result.threadPartial).toBe(true);
    const long = { ...one, text: 'x'.repeat(MAX_TEXT_LENGTH + 1), quote: { ...post('99'), text: 'q'.repeat(MAX_TEXT_LENGTH + 1) } };
    fetcher.mockReset().mockResolvedValueOnce(json(envelope(long))).mockResolvedValueOnce(json(envelope(long, [long])));
    const truncated = await fetchX('1', fetcher);
    expect(truncated.text).toHaveLength(MAX_TEXT_LENGTH); expect(truncated.quotes[0].text).toHaveLength(MAX_TEXT_LENGTH);
    expect(truncated.threadPartial).toBe(true);
  });
  it('handles a branching chain deterministically without merging siblings', async () => {
    const one = post('1');
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one)))
      .mockResolvedValueOnce(json(envelope(one, [post('3', '1'), post('2', '1'), one])))
      .mockResolvedValueOnce(json(envelope(post('2', '1'), [post('2', '1')])));
    const result = await fetchX('1', fetcher);
    expect(result.postIds).toEqual(['1', '2']); expect(result.threadPartial).toBe(true);
  });
  it('preserves long text from the live FxTwitter fixture', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(long)).mockResolvedValueOnce(json({ ...long, thread: [long.status] }));
    const result = await fetchX(long.status.id, fetcher);
    // Native workerd rejects redirect:'error', unlike Node fetch. Mocked external
    // calls must still honor the runtime-supported redirect mode.
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
    expect(result.text).toBe(long.status.text); expect(result.text.length).toBeGreaterThan(1000);
    expect(result.text).toContain('search, deep research, and more.');
  });
  it('uses the real thread fixture including the focal status returned separately', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json({ ...fixture, thread: null })).mockImplementation(async () => json(fixture));
    const result = await fetchX(fixture.status.id, fetcher);
    expect(result.postIds[0]).toBe(fixture.status.id); expect(result.postIds).toHaveLength(new Set([fixture.status.id, ...fixture.thread.map(post => post.id)]).size);
    expect(new Set(result.postIds).size).toBe(result.postIds.length); expect(result.threadPartial).toBe(false);
  });
  it('records structured quote text/author and photo URLs without nested HTML or recursive quotes', async () => {
    const quote = { ...post('50', null, 'quoted', '50'), text: 'Quoted &amp; text', quote: post('51') };
    const one = { ...post('1'), quote, media: { photos: [{ url: 'https://pbs.twimg.com/image.jpg' }, { url: 'javascript:bad' }] } };
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one))).mockResolvedValueOnce(json(envelope(one, [one])));
    const result = await fetchX('1', fetcher);
    expect(result.quotes).toEqual([{ post_id: '50', url: 'https://x.com/i/status/50', author: { name: 'quoted', screen_name: 'quoted' }, text: 'Quoted & text' }]);
    expect(result.images).toEqual(['https://pbs.twimg.com/image.jpg']);
    expect(result.text).toBe('Post 1');
  });
  it('parses quote and photo shapes observed on the public OpenAI account', async () => {
    for (const fixture of [quoteFixture, imageFixture]) {
      const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(fixture))
        .mockResolvedValueOnce(json({ ...fixture, thread: [fixture.status] }));
      const result = await fetchX(fixture.status.id, fetcher);
      if ('quote' in fixture.status) expect(result.quotes[0]).toMatchObject({ post_id: fixture.status.quote.id, text: fixture.status.quote.text });
      else expect(result.images).toContain(imageFixture.status.media.photos[0].url);
    }
  });
  it('falls back to vxTwitter and supports qrt, author, images and reply IDs', async () => {
    const qrt = { ...vx, tweetID: '42', text: 'Quoted' };
    const status = { ...vx, qrt, media_extended: [{ type: 'image', url: 'https://pbs.twimg.com/vx.jpg' }] };
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(json(status)).mockResolvedValueOnce(new Response(null, { status: 502 }));
    const result = await fetchX(vx.tweetID, fetcher);
    expect(result.text).toBe(vx.text); expect(result.quotes[0].post_id).toBe('42'); expect(result.images).toEqual(['https://pbs.twimg.com/vx.jpg']);
    expect(result.threadPartial).toBe(true); expect(result.author).toBe('Naval (@naval)');
  });
  it('falls back on malformed payloads and reports Syndication truncation', async () => {
    const syndication = { id_str: '1', text: 'Short', user: { name: 'Org', screen_name: 'org' }, photos: [{ url: 'https://pbs.twimg.com/s.jpg' }], created_at: '2025-01-01T00:00:00Z' };
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json({ status: { id: 'wrong' } }))
      .mockResolvedValueOnce(json({})).mockResolvedValueOnce(json(syndication)).mockResolvedValueOnce(new Response(null, { status: 404 }));
    const result = await fetchX('1', fetcher);
    expect(result.text).toBe('Short'); expect(result.warning).toBe('syndication_may_truncate'); expect(result.threadPartial).toBe(true);
    expect(String(fetcher.mock.calls[2][0])).toContain('cdn.syndication.twimg.com/tweet-result?id=1');
  });
  it('keeps an unavailable quote as a warning and fails cleanly when all providers fail', async () => {
    const one = { ...post('1'), quote: { type: 'tombstone', id: '50' } };
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(one))).mockResolvedValueOnce(json(envelope(one, [one])));
    expect((await fetchX('1', fetcher)).warning).toBe('quote_unavailable');
    fetcher.mockReset().mockRejectedValue(new Error('secret response body'));
    await expect(fetchX('1', fetcher)).rejects.toThrow('fx:request_failed;vx:request_failed;syndication:request_failed');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});


describe('X articles', () => {
  const run = async (status: unknown) => fetchX('2103443907598336160', vi.fn<Fetcher>()
    .mockResolvedValueOnce(json(envelope(status))).mockResolvedValueOnce(json(envelope(status, [status]))));
  it('converts article blocks, title, images and excludes its own URL', async () => {
    const s = articleFixture.status, result = await run(s);
    expect(result.sourceTitle).toBe(s.article.title);
    expect(result.text).toContain('## ' + s.article.content.blocks.find(b => b.type === 'header-two')!.text);
    expect(result.text).toContain('- ' + s.article.content.blocks.find(b => b.type === 'unordered-list-item')!.text);
    const ordered = s.article.content.blocks.filter(b => b.type === 'ordered-list-item');
    expect(result.text).toContain(`1. ${ordered[0].text}\n\n2. ${ordered[1].text}`);
    expect(result.text).toContain(`1. ${ordered[2].text}`);
    expect(result.text).toContain('> ' + s.article.content.blocks.find(b => b.type === 'blockquote')!.text);
    expect(result.text).toContain('[画像: テスト用キャプション]');
    expect(result.text).not.toContain('[画像: ]'); expect(result.text).not.toContain('\n\n\n');
    expect(result.images[0]).toBe(s.article.cover_media.media_info.original_img_url);
    expect(result.images).toEqual([...new Set([s.article.cover_media, ...s.article.media_entities].filter(m => m.media_info.__typename === 'ApiImage').map(m => m.media_info.original_img_url).filter((u): u is string => !!u && u.startsWith('https://')))]);
    expect(result.refUrls).not.toContain(s.text); expect(result.threadPartial).toBe(false);
  });
  it('bounds article length and block count', async () => {
    const s = articleFixture.status;
    for (const blocks of [[{ type: 'unstyled', text: 'x'.repeat(MAX_TEXT_LENGTH + 1) }], Array.from({length: 5001}, () => ({type: 'unstyled', text: ''}))]) {
      const result = await run({ ...s, article: { ...s.article, content: { blocks, entityMap: [] } } });
      expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH); expect(result.threadPartial).toBe(true);
    }
  });
  it('uses fallback preview with warning', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(new Response(null, {status: 503})).mockResolvedValueOnce(json(vxArticle)).mockResolvedValueOnce(new Response(null, {status: 503}));
    const result = await fetchX(vxArticle.tweetID, fetcher);
    expect(result.text).toBe(`${vxArticle.article.title}\n\n${vxArticle.article.preview_text}`);
    expect(result.images).toContain(vxArticle.article.image); expect(result.threadPartial).toBe(true); expect(result.warning).toBe('syndication_may_truncate');
  });
  it('uses only title and preview for a quoted article', async () => {
    const s = articleFixture.status, result = await run({ ...s, article: undefined, text: 'comment', quote: { ...s, id: '42' } });
    expect(result.quotes[0].text).toBe(`${s.article.title}\n\n${s.article.preview_text}`);
  });
  it('ignores malformed articles', async () => {
    const s = articleFixture.status;
    for (const article of [{title: 123}, {...s.article, content: {blocks: 'bad'}}]) {
      const result = await run({...s, article}); expect(result.text).toBe(s.text); expect(result.sourceTitle).toBe(s.text);
    }
  });
  it('retains commentary, removes expanded article links and preserves thread placement', async () => {
    const s = articleFixture.status, short = 'https://t.co/article', other = 'https://example.com/';
    const a = {...s, text: `Read this ${short} ${other}`, entities: {urls: [{url: short, expanded_url: s.text}]} };
    const next = {...post('2', s.id), author: s.author, replying_to: {status: s.id, screen_name: s.author.screen_name}};
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(json(envelope(a))).mockResolvedValueOnce(json(envelope(a, [a, next]))).mockResolvedValueOnce(json(envelope(next, [next])));
    const result = await fetchX(s.id, fetcher);
    expect(result.text).toContain(`Read this ${short} ${other}\n\n${s.article.title}`);
    expect(result.text).toContain('Post 2'); expect(result.refUrls).not.toContain(short); expect(result.refUrls).not.toContain(s.text); expect(result.refUrls).toContain(other);
  });
});
