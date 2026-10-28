// Pure URL rules shared by ingestion and the later karakeep importer.
export const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'twclid',
  'mc_cid', 'mc_eid', 'ref_src', 'ref_url', 'igshid', 'igsh', '_ga', '_gl',
]);
const X_HOSTS = new Set(['x.com', 'twitter.com', 'mobile.twitter.com', 'mobile.x.com',
  'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com']);
export function isXHost(host: string) {
  return X_HOSTS.has(host.toLowerCase().replace(/\.$/, '').replace(/^www\./, ''));
}

export function extractFirstUrl(text: string): string | null {
  const match = /https?:\/\/[^\s<>"'「」『』【】]+/i.exec(text);
  if (!match) return null;
  let url = match[0].replace(/[.,!?;:。、，．！？；：]+$/, '');
  // Keep balanced parentheses in Wikipedia and similar URLs.
  for (const [open, close] of [['(', ')'], ['[', ']'], ['（', '）']]) {
    while (url.endsWith(close) && url.split(close).length > url.split(open).length) url = url.slice(0, -1);
  }
  return url;
}

export function dedupeKey(canonicalUrl: string) {
  const url = new URL(canonicalUrl);
  if (isXHost(url.hostname)) {
    const match = /^\/i\/status\/(\d{1,20})\/?$/.exec(url.pathname);
    if (match && !url.port && !/^0+$/.test(match[1])) return `x:${BigInt(match[1]).toString()}`;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  // A single trailing slash is equivalent to none; the root path collapses to empty.
  const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  return `web:${host}${url.port ? `:${url.port}` : ''}${path}${url.search}`;
}

export function normalizeUrl(input: string) {
  const url = new URL(input.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid_url');
  if (url.href.length > 8192) throw new Error('invalid_url');
  url.hash = '';
  if (isXHost(url.hostname)) {
    const match = /^\/(?:i\/web|i|[A-Za-z0-9_]+)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname);
    if (match && match[1].length <= 20 && !url.port && !/^0+$/.test(match[1])) {
      const postId = BigInt(match[1]).toString();
      return { canonicalUrl: `https://x.com/i/status/${postId}`, kind: 'x' as const, postId };
    }
    url.search = '';
    return { canonicalUrl: url.href, kind: 'web' as const, postId: null };
  }
  // URL already lowercases scheme/host and removes default ports.
  const kept = url.search.slice(1).split('&').filter(part => {
    const key = new URLSearchParams(`key=${part.split('=', 1)[0]}`).get('key')?.toLowerCase() ?? '';
    return !key.startsWith('utm_') && !TRACKING_PARAMS.has(key);
  });
  // Preserve order, duplicate values and escaping of meaningful query parameters.
  url.search = kept.length && kept.join('&') ? `?${kept.join('&')}` : '';
  return { canonicalUrl: url.href, kind: 'web' as const, postId: null };
}
