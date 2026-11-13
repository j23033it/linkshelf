import { describe, expect, it } from 'vitest';
import { extractHtml } from '../src/server/content/web';
const page = (meta: string) => extractHtml(`<html><head>${meta}</head><body>本文</body></html>`, new URL('https://example.com/path/page'));
describe('thumbnail metadata', () => {
  it('uses the first valid secure image in priority order and resolves relative paths', async () => {
    const result = await page('<meta property="og:image" content="/og.png"><meta property="og:image:secure_url" content="http://bad.example/x"><meta name="twitter:image" content="https://example.com/twitter.png">');
    expect(result.thumbnail).toBe('https://example.com/og.png');
    expect((await page('<meta property="og:image:secure_url" content="../secure.png"><meta property="og:image" content="/og.png">')).thumbnail).toBe('https://example.com/secure.png');
    expect((await page(`<meta property="og:image" content="data:image/png;base64,abc"><meta name="twitter:image" content="https://example.com/${'x'.repeat(2049)}">`)).thumbnail).toBeNull();
  });
});
