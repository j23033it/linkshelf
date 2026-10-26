import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWeb, MAX_HTML_BYTES, MAX_PDF_BYTES } from '../src/server/content/web';
import type { Fetcher } from '../src/server/content/http';
const conversion = (data = '# 本文\n記事の本文です。') => ({ id: 'test', name: 'test', mimeType: 'text/html', format: 'markdown' as const, data, tokens: 10 });
const markdown = () => ({ toMarkdown: vi.fn<Ai['toMarkdown']>().mockResolvedValue(conversion()) });
const page = (body: string | Uint8Array<ArrayBuffer> = '<head><title>元タイトル</title><meta name="author" content="著者"></head><body><meta property="og:title" content="BAD"><p>本文</p></body>', type = 'text/html') => new Response(body, { headers: { 'Content-Type': type } });
describe('toMarkdown content retrieval with local mocks only', () => {
  afterEach(() => vi.restoreAllMocks());
  it('sends UTF-8 HTML, limits output, reads head metadata only and explicitly disables embedded images', async () => {
    const ai = markdown(); ai.toMarkdown.mockResolvedValue(conversion('# 本文\n' + 'あ'.repeat(31_000)));
    const result = await fetchWeb('https://example.com/article', vi.fn<Fetcher>().mockResolvedValue(page()), ai);
    expect(result.text).toHaveLength(30_000); expect(result.sourceTitle).toBe('元タイトル'); expect(result.author).toBe('著者');
    const [file, options] = ai.toMarkdown.mock.calls[0];
    expect(file).toMatchObject({ name: 'page.html' });
    expect(options).toMatchObject({ conversionOptions: { html: { images: { convert: false, convertOGImage: false, maxConvertedImages: 0 } }, pdf: { images: { convert: false, maxConvertedImages: 0 } } } });
  });
  it('decodes Shift_JIS before uploading UTF-8 and retains Japanese metadata', async () => {
    const bytes = new Uint8Array([...new TextEncoder().encode('<head><title>'), 0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, ...new TextEncoder().encode('</title></head><p>body</p>')]);
    const ai = markdown(); const result = await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(page(bytes, 'text/html;charset=Shift_JIS')), ai);
    const file = ai.toMarkdown.mock.calls[0][0] as MarkdownDocument;
    expect(await file.blob.text()).toContain('日本語'); expect(result.sourceTitle).toBe('日本語');
    expect(file.blob.type).toContain('utf-8');
  });
  it('converts PDF only with a PDF signature and retains filename metadata', async () => {
    const ai = markdown();
    const result = await fetchWeb('https://example.com/paper%20one.pdf', vi.fn<Fetcher>().mockResolvedValue(page('%PDF-1.7\nmock content', 'application/pdf')), ai);
    expect(result.sourceTitle).toBe('paper one.pdf'); expect(result.text).toContain('# 本文');
    const file = ai.toMarkdown.mock.calls[0][0] as MarkdownDocument;
    expect(file.name).toBe('document.pdf'); expect(file.blob.type).toBe('application/pdf');
    ai.toMarkdown.mockClear();
    const invalid = await fetchWeb('https://example.com/invalid.pdf', vi.fn<Fetcher>().mockResolvedValue(page('PNG image', 'application/pdf')), ai);
    expect(ai.toMarkdown).not.toHaveBeenCalled(); expect(invalid.warning).toBe('markdown_failed');
  });
  it.each(['image/png', 'image/jpeg', 'image/svg+xml', 'application/octet-stream', 'application/json', 'text/plain'])('never sends %s to the converter', async type => {
    const ai = markdown(), cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { 'Content-Type': type } });
    expect((await fetchWeb('https://example.com/file', vi.fn<Fetcher>().mockResolvedValue(response), ai)).warning).toBe('non_html');
    expect(ai.toMarkdown).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalled();
  });
  it.each([
    ['PNG', [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]],
    ['JPEG', [255, 216, 255, 224]], ['GIF', [...new TextEncoder().encode('GIF89a')]],
    ['WebP', [...new TextEncoder().encode('RIFF1234WEBP')]],
    ['AVIF', [0, 0, 0, 32, ...new TextEncoder().encode('ftypavif')]],
    ['BMP', [66, 77, 1, 0]], ['ICO', [0, 0, 1, 0]], ['CUR', [0, 0, 2, 0]],
    ['SVG', [...new TextEncoder().encode('<?xml version="1.0"?><!-- image --><svg xmlns="http://www.w3.org/2000/svg"></svg>')]],
    ['binary HTML', [...new TextEncoder().encode('<html><body>'), 0, 1, 2]],
    ['JSON', [...new TextEncoder().encode('{"html":"<p>text</p>"}')]],
  ])('rejects %s disguised as text/html before conversion or fallback', async (_name, bytes) => {
    const ai = markdown();
    await expect(fetchWeb('https://example.com/image', vi.fn<Fetcher>().mockResolvedValue(page(new Uint8Array(bytes))), ai)).rejects.toThrow('invalid_html');
    expect(ai.toMarkdown).not.toHaveBeenCalled();
  });
  it('falls back to bounded HTML extraction on conversion rejection, invalid result or missing binding', async () => {
    const ai = markdown(); ai.toMarkdown.mockRejectedValueOnce(new Error('quota exceeded'))
      .mockResolvedValueOnce({ id: 'error', name: 'page', mimeType: 'text/html', format: 'error', error: 'failure' })
      .mockResolvedValueOnce(conversion(''));
    for (let i = 0; i < 3; i++) {
      const result = await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(page()), ai);
      expect(result.text).toBe('本文'); expect(result.warning).toBe('markdown_fallback');
    }
    expect((await fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(page()))).text).toBe('本文');
  });
  it('does not pretend to extract a failed PDF as HTML', async () => {
    const ai = markdown(); ai.toMarkdown.mockRejectedValue(new Error('offline'));
    const result = await fetchWeb('https://example.com/file.pdf', vi.fn<Fetcher>().mockResolvedValue(page('%PDF-1.7', 'application/pdf')), ai);
    expect(result.text).toBe(''); expect(result.warning).toBe('markdown_failed');
  });
  it.each([['text/html', MAX_HTML_BYTES], ['application/pdf', MAX_PDF_BYTES]] as const)('enforces the %s byte cap before conversion', async (type, cap) => {
    const ai = markdown(); const response = page('small', type); response.headers.set('Content-Length', String(cap + 1));
    await expect(fetchWeb('https://example.com', vi.fn<Fetcher>().mockResolvedValue(response), ai)).rejects.toThrow('response_too_large');
    expect(ai.toMarkdown).not.toHaveBeenCalled();
  });
});
