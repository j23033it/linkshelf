import { describe, expect, it } from 'vitest';
import { dedupeKey, extractFirstUrl, normalizeUrl, TRACKING_PARAMS } from '../src/shared/url';

describe('shared URL normalization', () => {
  it.each(['x.com', 'twitter.com', 'mobile.twitter.com', 'mobile.x.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'])('normalizes %s by post ID', host => {
    for (const prefix of ['', 'www.']) for (const path of ['old_name/status', 'NewName/status', 'i/web/status', 'i/status']) {
      for (const tail of ['', '/', '/photo/1', '/video/2']) {
        expect(normalizeUrl(`http://${prefix}${host}/${path}/1234567890123456789${tail}?s=20&t=abc#x`))
          .toEqual({ canonicalUrl: 'https://x.com/i/status/1234567890123456789', kind: 'x', postId: '1234567890123456789' });
      }
    }
  });
  it('removes only tracking parameters, preserving meaningful query encoding and ordering', () => {
    const trackers = [...TRACKING_PARAMS, 'utm_source', 'UTM_campaign', 'UtM_custom'].map(key => `${key}=test`).join('&');
    expect(normalizeUrl(`HTTPS://EXAMPLE.COM:443/a%2Fb?${trackers}&q=a%20b&ref=keep&q=two&flag#section`).canonicalUrl)
      .toBe('https://example.com/a%2Fb?q=a%20b&ref=keep&q=two&flag');
    expect(normalizeUrl('HTTP://EXAMPLE.COM:80/path#section').canonicalUrl).toBe('http://example.com/path');
    expect(normalizeUrl('https://example.com:8443/?page=2').canonicalUrl).toBe('https://example.com:8443/?page=2');
    expect(normalizeUrl('https://example.com/?%75tm_source=x&a=1').canonicalUrl).toBe('https://example.com/?a=1');
    expect(normalizeUrl('https://x.com.evil.example/user/status/123').kind).toBe('web');
  });
  it.each(['javascript:alert(1)', 'file:///c:/x', 'data:text/plain,test', 'ftp://example.com', 'not a url',
    'https://user:password@example.com'])('rejects %s', url => {
    expect(() => normalizeUrl(url)).toThrow();
  });
  it('is idempotent, including leading zero IDs and ID values beyond Number precision', () => {
    for (const input of ['https://x.com/foo/status/000123', 'https://twitter.com/a/status/1999999999999999999?s=1', 'https://example.com/?b=2&utm_x=1&a=3',
      'https://example.com/??a=1', 'https://example.com/???a=1', 'https://example.com/??utm_source=meaningful']) {
      const result = normalizeUrl(input);
      expect(normalizeUrl(result.canonicalUrl)).toEqual(result);
      if (input.includes('/??')) expect(result.canonicalUrl).toBe(input);
    }
    expect(normalizeUrl('https://www.x.com./name/status/123').canonicalUrl).toBe('https://x.com/i/status/123');
  });
  it.each(['https://x.com/user', 'https://twitter.com/i/article/123', 'https://x.com/user/status/nope',
    'https://x.com/user/status/0', 'https://x.com:8443/user/status/123', 'https://x.com/user/status/123/other'])(
    'saves non-post X URLs without query or fragment: %s', input => {
      const result = normalizeUrl(`${input}?utm_source=x&meaningful=1#section`);
      expect(result).toEqual({ canonicalUrl: input, kind: 'web', postId: null });
      expect(normalizeUrl(result.canonicalUrl)).toEqual(result);
    });
  it.each([
    ['共有したい記事 https://example.com/page?s=1\n著者', 'https://example.com/page?s=1'],
    ['記事「https://example.com/path」。', 'https://example.com/path'],
    ['[link](https://example.com/a_(b)).', 'https://example.com/a_(b)'],
    ['<HTTPS://EXAMPLE.COM/a> https://second.example/', 'HTTPS://EXAMPLE.COM/a'],
    ['URL なし', null],
  ])('extracts the first shared URL: %s', (text, expected) => { expect(extractFirstUrl(text)).toBe(expected); });
});

describe('dedupe keys', () => {
  it('identifies X posts by normalized post ID', () => {
    expect(dedupeKey('https://x.com/i/status/123')).toBe('x:123');
    expect(dedupeKey('https://www.x.com/i/status/000123/')).toBe('x:123');
    expect(dedupeKey('https://twitter.com/i/status/1999999999999999999')).toBe('x:1999999999999999999');
  });
  it('ignores www, one trailing slash and the scheme for web pages', () => {
    expect(dedupeKey('https://www.example.com/article/')).toBe('web:example.com/article');
    expect(dedupeKey('http://example.com/article')).toBe('web:example.com/article');
    expect(dedupeKey('HTTPS://WWW.Example.COM/article')).toBe('web:example.com/article');
    expect(dedupeKey('https://example.com/')).toBe('web:example.com');
    expect(dedupeKey('https://example.com')).toBe('web:example.com');
  });
  it('keeps case-sensitive paths, ports and query ordering exactly', () => {
    expect(dedupeKey('https://example.com:8443/Article/?b=2&a=1')).toBe('web:example.com:8443/Article?b=2&a=1');
    expect(dedupeKey('https://example.com/path?a=%2F&a=1')).toBe('web:example.com/path?a=%2F&a=1');
    expect(dedupeKey('https://example.com/path/?' + 'q=' + 'x'.repeat(10))).toBe('web:example.com/path?q=xxxxxxxxxx');
  });
  it('keeps non-post X URLs distinct from posts', () => {
    expect(dedupeKey('https://x.com/user')).toBe('web:x.com/user');
    expect(dedupeKey('https://x.com/user/status/123')).toBe('web:x.com/user/status/123');
  });
});
