import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../src/server/crypto';
import { processItem, summaryMessages, type AiItem } from '../src/server/ai/process';
import { estimateInputTokens, requestBody, MAX_OUTPUT_TOKENS } from '../src/server/ai/gateway';
import { fetchImages } from '../src/server/ai/images';
import { DEFAULT_MODELS, type Provider } from '../src/server/ai/model';
import type { Fetcher } from '../src/server/content/http';
import type { Bindings } from '../src/server/types';
import { mockQueue } from './queue-mock';

const secret = btoa('i'.repeat(32));
const bindings: Bindings = { ...env, JOBS: mockQueue(), RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173', SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'test-token', CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway' };
const summary = { title: '日本語の記事タイトルです', points: ['最初の要点です', '次の要点です', '最後の要点です'], summary: '記事の要約です。', tags: ['技術'], list_ids: [] };
const completion = (content: unknown = summary) => Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
const image = (n: number) => `https://pbs.twimg.com/media/id${n}?format=png&name=large`;
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const jpeg = new Uint8Array([255, 216, 255]);
const webp = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]);
async function configure(provider: Provider = 'google', fallback: Provider | null = null) {
  await env.DB.prepare(`UPDATE settings SET ai_provider=?,ai_model=?,ai_api_key_encrypted=?,ai_fallback_provider=?,ai_fallback_model=?,ai_fallback_api_key_encrypted=?,ai_primary_cooldown_until=0 WHERE id=1`)
    .bind(provider, DEFAULT_MODELS[provider], await encrypt('key', secret), fallback, fallback ? DEFAULT_MODELS[fallback] : null, fallback ? await encrypt('key', secret) : null).run();
}
async function item(urls: string[], kind = 'x') {
  const id = crypto.randomUUID(), url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,status,created_at,image_urls,dedupe_key)
    VALUES(?,?,?,?,'web','本文です','done','pending',?,?,?)`).bind(id, url, url, kind, Date.now(), JSON.stringify(urls), url).run();
  return id;
}
function fixture(imageResponse: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response(png), ai: (n: number) => Response = () => completion()) {
  const urls: string[] = [], bodies: any[] = [];
  const fetcher = vi.fn<Fetcher>().mockImplementation(async (url, init) => {
    if (String(url).startsWith('https://pbs.twimg.com/')) { urls.push(String(url)); return imageResponse(String(url), init); }
    bodies.push(JSON.parse(String(init?.body))); return ai(bodies.length);
  });
  return { fetcher, urls, bodies };
}
const parts = (body: any) => body.messages[1].content;
describe('X image summaries', () => {
  beforeEach(async () => configure());
  it('normalizes and deduplicates the first four allowed images and sniffs MIME', async () => {
    const f = fixture(async url => new Response(url.includes('id1') ? jpeg : url.includes('id2') ? webp : png, { headers: { 'Content-Type': 'text/html' } }));
    const id = await item(['https://pbs.twimg.com/media/id1.png?format=webp', 'https://example.com/no', image(2), image(1), 'https://pbs.twimg.com/media/id3?format=webp', 'https://pbs.twimg.com/media/id4.jpeg?name=orig', image(5)]);
    expect(await processItem(bindings, id, f.fetcher)).toBe('done');
    expect(f.urls).toEqual([1, 2, 3, 4].map(n => `https://pbs.twimg.com/media/id${n}?format=jpg&name=small`));
    expect(parts(f.bodies[0]).slice(1).map((p: any) => p.image_url.url.split(';')[0])).toEqual(['data:image/jpeg', 'data:image/webp', 'data:image/png', 'data:image/png']);
    expect(f.bodies[0].messages[0].content).toContain('添付画像');
    expect(f.fetcher.mock.calls.filter(([u]) => String(u).includes('pbs.twimg.com')).every(([, init]) => init?.redirect === 'manual' && !init?.headers && !!init?.signal)).toBe(true);
  });
  it('discards untrusted and malformed URLs', async () => {
    const id = await item(['http://pbs.twimg.com/media/id', 'https://evil.test/media/id', 'https://pbs.twimg.com/ext_tw_video_thumb/id', 'bad', 'https://pbs.twimg.com/media/a/b', 'https://pbs.twimg.com/media/id.gif']);
    const row = await env.DB.prepare('SELECT * FROM items WHERE id=?').bind(id).first<AiItem>();
    const expected = requestBody('google', DEFAULT_MODELS.google, summaryMessages(row!, [], []), MAX_OUTPUT_TOKENS);
    const f = fixture(); expect(await processItem(bindings, id, f.fetcher)).toBe('done');
    expect(f.urls).toEqual([]); expect(typeof parts(f.bodies[0])).toBe('string');
    expect(f.bodies[0]).toEqual(expected);
  });
  it.each(['openai', 'deepseek', 'engy'] as Provider[])('does not fetch images for %s', async provider => {
    await configure(provider); const f = fixture(); expect(await processItem(bindings, await item([image(1)]), f.fetcher)).toBe('done'); expect(f.urls).toEqual([]);
  });
  it('does not fetch images for paid Google, web, or a cooldown fallback', async () => {
    await env.DB.prepare("INSERT INTO ai_model_prices(provider,model,input_per_mtok,cached_input_per_mtok,cache_write_per_mtok,output_per_mtok) VALUES('google',?,1,1,1,1)").bind(DEFAULT_MODELS.google).run();
    let f = fixture(); expect(await processItem(bindings, await item([image(1)]), f.fetcher)).toBe('done'); expect(f.urls).toEqual([]);
    await env.DB.prepare('DELETE FROM ai_model_prices').run();
    f = fixture(); expect(await processItem(bindings, await item([image(1)], 'web'), f.fetcher)).toBe('done'); expect(f.urls).toEqual([]);
    await configure('google', 'engy'); await env.DB.prepare('UPDATE settings SET ai_primary_cooldown_until=?').bind(Date.now() + 60000).run();
    f = fixture(); expect(await processItem(bindings, await item([image(1)]), f.fetcher)).toBe('done'); expect(f.urls).toEqual([]);
  });
  it('does not fetch images for quote addendum', async () => {
    const target = await item([], 'x'); await env.DB.prepare("UPDATE items SET status='done',title_summary='既存',detail_summary='既存' WHERE id=?").bind(target).run();
    const id = await item([image(1)]); await env.DB.prepare('UPDATE items SET quote_target_id=?,quote_pending=1 WHERE id=?').bind(target, id).run();
    const f = fixture(undefined, () => completion({ new_info: false, addendum: '' })); expect(await processItem(bindings, id, f.fetcher)).toBe('done'); expect(f.urls).toEqual([]);
  });
  it.each(['network', 'timeout', 'oversize', 'invalid', '404', '302'])('ignores image %s failures', async failure => {
    const f = fixture(async (_url, init) => {
      if (failure === 'network') throw new Error('network');
      if (failure === 'timeout') { init?.signal?.throwIfAborted(); throw new Error('timeout'); }
      if (failure === 'oversize') return new Response(new Uint8Array(200 * 1024 + 1));
      if (failure === 'invalid') return new Response('not an image');
      return new Response(null, { status: Number(failure) });
    });
    if (failure === 'timeout') vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => AbortSignal.abort());
    const id = await item([image(1)]); expect(await processItem(bindings, id, f.fetcher)).toBe('done');
    expect(typeof parts(f.bodies[0])).toBe('string'); expect(await env.DB.prepare('SELECT error FROM items WHERE id=?').bind(id).first('error')).toBeNull(); vi.restoreAllMocks();
  });
  it('sends only successful images', async () => {
    const f = fixture(async url => url.includes('id1') ? new Response(png) : new Response(null, { status: 404 }));
    expect(await processItem(bindings, await item([image(1), image(2)]), f.fetcher)).toBe('done'); expect(parts(f.bodies[0])).toHaveLength(2);
  });
  it('accepts an image at 200 KiB and rejects one byte more', async () => {
    const fetcher: Fetcher = async url => {
      const bytes = new Uint8Array(200 * 1024 + (String(url).includes('id2') ? 1 : 0)); bytes.set(png);
      return new Response(bytes);
    };
    const images = await fetchImages(JSON.stringify([image(1), image(2)]), fetcher);
    expect(images).toHaveLength(1);
    expect(atob(images[0].split(',')[1])).toHaveLength(200 * 1024);
  });
  it('accepts exactly 512 KiB in total and rejects further bytes', async () => {
    const sizes = [200 * 1024, 200 * 1024, 112 * 1024, 12];
    const fetcher: Fetcher = async url => {
      const index = Number(/id(\d+)/.exec(String(url))![1]) - 1;
      const bytes = new Uint8Array(sizes[index]); bytes.set(png); bytes[bytes.length - 1] = index;
      return new Response(bytes);
    };
    const images = await fetchImages(JSON.stringify([1, 2, 3, 4].map(image)), fetcher);
    expect(images.map(data => atob(data.split(',')[1]).length)).toEqual(sizes.slice(0, 3));
  });
  it('selects in URL order independently of completion order, including later smaller images', async () => {
    const sizes = [200, 200, 200, 100].map(kib => kib * 1024);
    const run = async (completionOrder: number[]) => {
      const releases: Array<() => void> = [];
      const fetcher: Fetcher = async url => {
        const index = Number(/id(\d+)/.exec(String(url))![1]) - 1;
        await new Promise<void>(resolve => { releases[index] = resolve; });
        const bytes = new Uint8Array(sizes[index]); bytes.set(png); bytes[bytes.length - 1] = index;
        return new Response(bytes);
      };
      const result = fetchImages(JSON.stringify([1, 2, 3, 4].map(image)), fetcher);
      expect(releases).toHaveLength(4);
      for (const index of completionOrder) { releases[index](); await Promise.resolve(); }
      return result;
    };
    const forward = await run([0, 1, 2, 3]);
    const reverse = await run([3, 2, 1, 0]);
    expect(reverse).toEqual(forward);
    expect(forward.map(data => { const decoded = atob(data.split(',')[1]); return [decoded.length, decoded.charCodeAt(decoded.length - 1)]; }))
      .toEqual([[sizes[0], 0], [sizes[1], 1], [sizes[3], 3]]);
  });
  it.each([400, 413])('retries a primary HTTP %s once without images and settles both', async status => {
    const id = await item([image(1)]), f = fixture(undefined, n => n === 1 ? new Response(null, { status }) : completion());
    expect(await processItem(bindings, id, f.fetcher)).toBe('done'); expect(f.urls).toHaveLength(1); expect(f.bodies).toHaveLength(2);
    expect(Array.isArray(parts(f.bodies[0]))).toBe(true); expect(typeof parts(f.bodies[1])).toBe('string');
    expect((await env.DB.prepare('SELECT state,error FROM ai_usage WHERE item_id=? ORDER BY rowid').bind(id).all()).results).toEqual([{ state: 'uncertain', error: `ai_http_${status}` }, { state: 'settled', error: null }]);
    expect(await env.DB.prepare('SELECT ai_call_count FROM items WHERE id=?').bind(id).first('ai_call_count')).toBe(2);
  });
  it.each([400, 413])('stops after a second HTTP %s', async status => {
    const f = fixture(undefined, () => new Response(null, { status })); expect(await processItem(bindings, await item([image(1)]), f.fetcher)).toBe('failed'); expect(f.bodies).toHaveLength(2);
  });
  it('never sends images on fallback or its engy repair', async () => {
    await configure('google', 'engy'); const f = fixture(undefined, n => n === 1 ? new Response(null, { status: 429 }) : n === 2 ? completion('invalid') : completion());
    expect(await processItem(bindings, await item([image(1)]), f.fetcher)).toBe('done'); expect(f.urls).toHaveLength(1); expect(f.bodies).toHaveLength(3);
    expect(typeof parts(f.bodies[1])).toBe('string'); expect(typeof parts(f.bodies[2])).toBe('string');
  });
  it('switches to fallback if the image-free retry is rate limited', async () => {
    await configure('google', 'engy'); const f = fixture(undefined, n => n === 1 ? new Response(null, { status: 400 }) : n === 2 ? new Response(null, { status: 429 }) : completion());
    const id = await item([image(1)]); expect(await processItem(bindings, id, f.fetcher)).toBe('done');
    expect(f.urls).toHaveLength(1); expect(f.bodies).toHaveLength(3); expect(typeof parts(f.bodies[1])).toBe('string'); expect(typeof parts(f.bodies[2])).toBe('string');
    expect((await env.DB.prepare('SELECT state,error FROM ai_usage WHERE item_id=? ORDER BY rowid').bind(id).all()).results).toEqual([
      { state: 'uncertain', error: 'ai_http_400' }, { state: 'uncertain', error: 'gateway_429' }, { state: 'settled', error: null }]);
  });
  it('reserves text estimate plus 1500 per accepted image at 200 KiB each', async () => {
    const bytes = new Uint8Array(200 * 1024); bytes.set(png);
    const id = await item([image(1), image(2), image(3), image(4)]), f = fixture(async () => new Response(bytes), () => new Response(null, { status: 400 }));
    expect(await processItem(bindings, id, f.fetcher)).toBe('failed');
    const body = f.bodies[0], content = parts(body), textBody = structuredClone(body);
    textBody.messages[1].content = [content[0]];
    const input = await env.DB.prepare('SELECT input_tokens FROM ai_usage WHERE item_id=? ORDER BY rowid LIMIT 1').bind(id).first('input_tokens');
    expect(content).toHaveLength(3);
    expect(input).toBe(estimateInputTokens(textBody) + 2 * 1500);
  });
});
