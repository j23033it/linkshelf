import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWeb, extractHtml, MAX_HTML_BYTES, MAX_HTML_EVENTS, MAX_REDIRECTS } from '../src/server/content/web';
import { MAX_TEXT_LENGTH } from '../src/server/content/types';
import type { Fetcher } from '../src/server/content/http';

const html = (text: string, headers: Record<string, string> = {}) => new Response(text, { headers: { 'Content-Type': 'text/html', ...headers } });
describe('Web text retrieval in workerd', () => {
  afterEach(() => vi.restoreAllMocks());
  it('collects implicit body text while excluding head and nested ignored subtrees', async () => {
    const result = await extractHtml('<!doctype html><title>Title</title><p>Hello world</p>', new URL('https://example.com'));
    expect(result.sourceTitle).toBe('Title'); expect(result.text).toBe('Hello world');
    expect((await extractHtml('<head><title>T</title>HEAD</head><nav><div><aside>BAD</aside></div>BAD</nav><p>Good</p>', new URL('https://example.com'))).text).toBe('Good');
  });
  it('prefers OG metadata and article, removes excluded subtrees, decodes entities, preserves paragraph boundaries', async () => {
    const result = await extractHtml(`<html><head><title>Fallback</title>
      <meta property="og:title" content="OG &amp; title"><meta property="og:site_name" content="Site"><meta name="author" content="Writer"></head>
      <body><header>HEADER</header><nav>NAV</nav><main>main extra<article><h1>見出し</h1><p>本文 &amp; &#26085;本語。</p>
      <p>次の段落</p><script>alert('bad')</script><style>.bad{}</style><aside>ASIDE</aside></article></main><footer>FOOTER</footer></body></html>`, new URL('https://example.com'));
    expect(result.sourceTitle).toBe('OG & title'); expect(result.siteName).toBe('Site'); expect(result.author).toBe('Writer');
    expect(result.text).toBe('見出し\n\n本文 & 日本語。\n\n次の段落');
    for (const value of ['main extra', 'HEADER', 'NAV', 'ASIDE', 'FOOTER', 'alert', '.bad', '<p>']) expect(result.text).not.toContain(value);
  });
  it('falls back to main, body, title and domain, with bounded plain text', async () => {
    const main = await extractHtml('<title>T</title><body>outside<main>inside</main></body>', new URL('https://example.com'));
    expect(main.sourceTitle).toBe('T'); expect(main.siteName).toBe('example.com'); expect(main.text).toBe('inside');
    const body = await extractHtml(`<body><p>${'あ'.repeat(MAX_TEXT_LENGTH + 5)}</p></body>`, new URL('https://example.com'));
    expect(body.text).toHaveLength(MAX_TEXT_LENGTH); expect(body.sourceTitle).toBe('example.com');
  });
  it.each([
    ['Shift_JIS', new Uint8Array([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea])],
    ['EUC-JP', new Uint8Array([0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec])],
  ])('decodes Japanese %s using header or meta declaration', async (charset, bytes) => {
    for (const inHeader of [true, false]) {
      const prefix = new TextEncoder().encode(`<html><head>${inHeader ? '' : `<meta http-equiv="Content-Type" content="text/html; charset=${charset}">`}</head><body>`);
      const suffix = new TextEncoder().encode('</body></html>');
      const payload = new Uint8Array([...prefix, ...bytes, ...suffix]);
      const fetcher = vi.fn<Fetcher>().mockResolvedValue(new Response(payload, { headers: { 'Content-Type': `text/html${inHeader ? `;charset=${charset}` : ''}` } }));
      expect((await fetchWeb('https://example.com', fetcher)).text).toBe('日本語');
    }
  });
  it('leaves PDF/non-HTML as an unfetched filename without reading the body', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'application/pdf' } }));
    const result = await fetchWeb('https://example.com/paper%20one.pdf', fetcher);
    expect(result.sourceTitle).toBe('paper one.pdf'); expect(result.text).toBe(''); expect(result.warning).toBe('non_html'); expect(cancel).toHaveBeenCalled();
  });
  it('rejects advertised and streamed oversized bodies', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(html('x', { 'Content-Length': String(MAX_HTML_BYTES + 1) }))
      .mockResolvedValueOnce(html(`<!--${'x'.repeat(MAX_HTML_BYTES + 1)}-->`));
    for (let i = 0; i < 2; i++) await expect(fetchWeb('https://example.com', fetcher)).rejects.toThrow('response_too_large');
  });
  it('stops feeding and cancels the upstream body when the saved text limit is reached', async () => {
    const cancel = vi.fn();
    let reads = 0;
    const bytes = new TextEncoder().encode(`<p>${'a'.repeat(1000)}</p>`);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { reads++; controller.enqueue(bytes); }, cancel,
    }, { highWaterMark: 0 });
    const result = await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(new Response(stream, { headers: { 'Content-Type': 'text/html' } })));
    expect(result.text.length).toBeGreaterThan(29_000); expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH);
    expect(reads).toBeLessThan(40); expect(cancel).toHaveBeenCalledOnce();
  });
  it('rejects gzip bodies that exceed the limit after decompression', async () => {
    const source = new Response(`<!--${'x'.repeat(MAX_HTML_BYTES + 1)}-->`).body!;
    const compressed = await new Response(source.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const body = new Response(compressed).body!.pipeThrough(new DecompressionStream('gzip'));
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(new Response(body, { headers: {
      'Content-Type': 'text/html', 'Content-Encoding': 'gzip', 'Content-Length': String(compressed.byteLength),
    } }));
    await expect(fetchWeb('https://example.com', fetcher)).rejects.toThrow('response_too_large');
  });
  it('bounds parser callbacks on dense elements and reports the earlier cutoff', async () => {
    const result = await extractHtml(`<article>${'<p>a</p>'.repeat(MAX_HTML_EVENTS * 100)}</article>`, new URL('https://example.com'));
    expect(result.warning).toBe('html_parse_limit');
    expect(result.text.length).toBeGreaterThan(0); expect(result.text.length).toBeLessThan(1000);
  });
  it('propagates mid-stream disconnection and cancels a stalled response at the deadline', async () => {
    const cancel = vi.fn();
    let reads = 0;
    const disconnected = new ReadableStream<Uint8Array>({ pull(controller) {
      if (reads++) controller.error(new Error('connection_reset'));
      else controller.enqueue(new TextEncoder().encode('<p>partial</p>'));
    } });
    await expect(fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(new Response(disconnected, { headers: { 'Content-Type': 'text/html' } })))).rejects.toThrow('connection_reset');
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(25));
    for (const initialSize of [10, 5000]) {
      cancel.mockClear();
      const stalled = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`<p>${'a'.repeat(initialSize)}`));
      }, cancel });
      await expect(fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(new Response(stalled, { headers: { 'Content-Type': 'text/html' } })))).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(cancel).toHaveBeenCalledOnce();
    }
  });
  it('honors BOM → header → real meta → UTF-8, ignoring commented/script declarations', async () => {
    const text = '<meta charset="made-up"><p>日本語</p>';
    for (const encoding of ['utf-8', 'utf-16le', 'utf-16be']) {
      const payload = encoding === 'utf-8' ? new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)])
        : new Uint8Array([...(encoding === 'utf-16le' ? [0xff, 0xfe] : [0xfe, 0xff]),
          ...Array.from(text).flatMap(char => encoding === 'utf-16le'
            ? [char.charCodeAt(0) & 255, char.charCodeAt(0) >> 8] : [char.charCodeAt(0) >> 8, char.charCodeAt(0) & 255])]);
      // Deliberately split the BOM and tags across network chunks.
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({ pull(controller) {
        if (offset === payload.length) controller.close();
        else controller.enqueue(payload.subarray(offset, ++offset));
      } });
      expect((await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/html;charset=made-up' } })))).text).toBe('日本語');
    }
    for (const prefix of ['<!-- <meta charset="made-up"> -->', '<script>const s = \'<meta charset="made-up">\'</script>', '<div data-value=\'<meta charset="made-up">\'></div>']) {
      expect((await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(html(`${prefix}<p>日本語</p>`)))).text).toBe('日本語');
    }
    expect((await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(html(text, { 'Content-Type': 'text/html;charset=utf-8' })))).text).toBe('日本語');
  });
  it('validates and bounds redirects, sends no caller credentials, and sets a deadline', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/article' } }))
      .mockResolvedValueOnce(html('<body>OK</body>'));
    expect((await fetchWeb('https://example.com/start', fetcher)).text).toBe('OK');
    expect(fetcher.mock.calls[1][0]).toBe('https://example.com/article');
    const init = fetcher.mock.calls[0][1]!;
    expect(init.redirect).toBe('manual'); expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).has('Authorization')).toBe(false); expect(new Headers(init.headers).has('Cookie')).toBe(false);
    fetcher.mockReset().mockImplementation(async () => new Response(null, { status: 302, headers: { Location: '/loop' } }));
    await expect(fetchWeb('https://example.com', fetcher)).rejects.toThrow('too_many_redirects');
    expect(fetcher).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
  });
  it.each(['http://localhost/', 'http://127.1/', 'http://0x7f000001/', 'http://10.0.0.1/', 'http://169.254.169.254/',
    'http://172.16.0.1/', 'http://192.168.1.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'https://user:pass@example.com', 'https://example.com:8443/', 'https://x.com/a/status/1', 'https://twitter.com/a',
    'https://x.com./name/status/123', 'http://host.internal./'])('blocks initial or redirected unsafe/X HTML URL %s', async target => {
    const fetcher = vi.fn<Fetcher>().mockImplementation(async () => new Response(null, { status: 302, headers: { Location: target } }));
    await expect(fetchWeb(target, fetcher)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
    await expect(fetchWeb('https://example.com', fetcher)).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('handles empty HTML, HTTP errors and unsupported charsets', async () => {
    expect((await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(html('<body><script>x</script></body>')))).warning).toBe('empty_content');
    await expect(fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(new Response(null, { status: 404 })))).rejects.toThrow('http_404');
    await expect(fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(html('x', { 'Content-Type': 'text/html;charset=made-up' })))).rejects.toThrow('unsupported_charset');
  });
});
