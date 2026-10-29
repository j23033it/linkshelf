import { env } from 'cloudflare:workers';
import { expect, it, vi } from 'vitest';
import { fetchItemContent } from '../src/server/content';
import { summaryMessages, type AiItem } from '../src/server/ai/process';
import { detail, decodeItem } from '../src/server/library';
import { mcpTools } from '../src/server/mcp';
import type { Fetcher } from '../src/server/content/http';
import type { Bindings } from '../src/server/types';

async function item(id = 'x', kind = 'x') {
  const url = kind === 'x' ? 'https://x.com/i/status/123' : 'https://web.example/article';
  await env.DB.prepare('INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key) VALUES(?,?,?,?,?,?,?)')
    .bind(id, url, url, kind, 'web', 1, kind === 'x' ? 'x:123' : 'web:web.example/article').run();
}
function fx(urls: string[], card?: object, fail = false) {
  const post = { id: '123', text: 'post', author: { name: 'A', screen_name: 'a' }, entities: { urls: urls.map(expanded_url => ({ expanded_url })) }, card };
  return vi.fn<Fetcher>().mockImplementation(async input => {
    const url = String(input);
    if (url.includes('api.fxtwitter.com')) return Response.json({ code: 200, status: post, thread: [] });
    if (fail) throw new Error('network');
    return new Response(`<html><title>Page</title><body>${'a'.repeat(10000)}</body></html>`, { headers: { 'content-type': 'text/html' } });
  });
}
it('selects at most two unique external links and truncates their content', async () => {
  await item();
  const fetcher = fx(['https://x.com/a/status/4', 'https://t.co/a', 'https://a.example/a', 'https://a.example/a', 'https://b.example/b', 'https://c.example/c']);
  expect(await fetchItemContent(env.DB, 'x', fetcher)).toBe('done');
  const pages = JSON.parse(String(await env.DB.prepare("SELECT linked_content FROM items WHERE id='x'").first('linked_content')));
  expect(pages.map((p: {url:string}) => p.url)).toEqual(['https://a.example/a', 'https://b.example/b']);
  expect(pages.every((p: {text:string}) => p.text.length <= 8000)).toBe(true);
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes('.example/'))).toHaveLength(2);
});
it('skips saved links and preserves successful X fetch on web failures with card fallback', async () => {
  await item(); await item('saved', 'web');
  const fetcher = fx(['https://web.example/article', 'https://a.example/a'], { url: 'https://a.example/a', title: 'Card', domain: 'a.example', description: 'Description' }, true);
  expect(await fetchItemContent(env.DB, 'x', fetcher)).toBe('done');
  expect(fetcher.mock.calls.some(([url]) => String(url) === 'https://web.example/article')).toBe(false);
  const row = await env.DB.prepare("SELECT linked_content,fetch_status,fetch_error FROM items WHERE id='x'").first();
  expect(row).toMatchObject({ fetch_status: 'done', fetch_error: null });
  expect(JSON.parse(String(row!.linked_content))).toEqual([{ url: 'https://a.example/a', title: 'Card', site: 'a.example', description: 'Description', text: '' }]);
});
it('omits failed links without cards, and skips external fetch for web items', async () => {
  await item(); const fetcher = fx(['https://a.example/a'], undefined, true);
  expect(await fetchItemContent(env.DB, 'x', fetcher)).toBe('done');
  expect(await env.DB.prepare("SELECT linked_content FROM items WHERE id='x'").first('linked_content')).toBeNull();
  await item('web', 'web'); const web = vi.fn<Fetcher>().mockResolvedValue(new Response('<p>Web body</p>', { headers: { 'content-type': 'text/html' } }));
  expect(await fetchItemContent(env.DB, 'web', web)).toBe('done'); expect(web).toHaveBeenCalledTimes(1);
});
it('reserves the same total input budget and keeps unlinked messages unchanged', () => {
  const base = { kind: 'x', canonical_url: 'https://x.com/i/status/123', content_text: 'a'.repeat(12000), quoted_content: 'q'.repeat(12000) } as AiItem;
  const original = summaryMessages(base, [], []);
  expect(summaryMessages({ ...base, linked_content: null }, [], [])).toEqual(original);
  for (const quote of [null, 'q'.repeat(12000)]) for (const body of ['a'.repeat(100), 'a'.repeat(12000)]) {
    const message = JSON.parse(summaryMessages({ ...base, content_text: body, quoted_content: quote, linked_content: 'l'.repeat(12000) }, [], [])[1].content);
    expect(message.body.length + message.quotes.length + message.linked_pages.length).toBeLessThanOrEqual(12000);
    expect(message.body.length).toBe(Math.min(body.length, 12000 - (quote ? 3000 : 0) - 3000));
    expect(message.quotes.length).toBe(Math.min(quote?.length ?? 0, 12000 - message.body.length - 3000));
  }
});
it('detail and MCP exclude linked text and description while export decoder retains them', async () => {
  await item(); const links = [{ url: 'https://a.example/', title: 'A', site: 'S', text: 'secret body', description: 'secret description' }];
  await env.DB.prepare("UPDATE items SET linked_content=? WHERE id='x'").bind(JSON.stringify(links)).run();
  expect((await detail(env.DB, 'x'))?.linked_content).toEqual([{url: links[0].url, title: 'A', site: 'S'}]);
  const result = await mcpTools.find(tool => tool.name === 'items_get')!.run(env as unknown as Bindings, { id: 'x' });
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(decodeItem({ linked_content: JSON.stringify(links) }).linked_content).toEqual(links);
});
it('judges media extensions by path, not by query values', async () => {
  await item();
  const fetcher = fx(['https://a.example/photo.jpg', 'https://b.example/article?image=cover.jpg']);
  expect(await fetchItemContent(env.DB, 'x', fetcher)).toBe('done');
  const pages = JSON.parse(String(await env.DB.prepare("SELECT linked_content FROM items WHERE id='x'").first('linked_content')));
  expect(pages.map((p: {url:string}) => p.url)).toEqual(['https://b.example/article?image=cover.jpg']);
});
it('does not fetch excluded-only links or links saved under an alias key', async () => {
  await item(); await item('saved', 'web');
  await env.DB.prepare("INSERT INTO item_keys(dedupe_key,item_id) VALUES('web:alias.example/a','saved')").run();
  const fetcher = fx(['https://mobile.x.com/a/status/4', 'https://t.co/a', 'https://alias.example/a']);
  expect(await fetchItemContent(env.DB, 'x', fetcher)).toBe('done');
  expect(fetcher.mock.calls.every(([url]) => String(url).includes('api.fxtwitter.com'))).toBe(true);
  expect(await env.DB.prepare("SELECT linked_content FROM items WHERE id='x'").first('linked_content')).toBeNull();
});
