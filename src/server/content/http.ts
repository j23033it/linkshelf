import { isIP } from 'node:net';
import { isXHost } from '../../shared/url';

export type Fetcher = typeof fetch;
export class FetchError extends Error {}
export const USER_AGENT = 'linkshelf/0.1 (personal bookmark content retrieval)';

// Validate every redirect, and never forward cookies, auth headers or caller headers.
export function publicUrl(input: string) {
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
    || (url.port && !['80', '443'].includes(url.port))
    || host === 'localhost' || !host.includes('.') || /\.(localhost|local|internal|test|invalid)$/.test(host)) {
    throw new FetchError('unsafe_url');
  }
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19))) throw new FetchError('unsafe_url');
  } else if (isIP(host) === 6) {
    // Conservatively reject literal IPv6 (including mapped IPv4) for bookmark fetches.
    throw new FetchError('unsafe_url');
  }
  if (isXHost(host)) throw new FetchError('x_html_disallowed');
  return url;
}

// Count decoded HTTP body bytes, not the compressed Content-Length. Split large
// upstream chunks so the HTML parser can stop feeding input as soon as it is full.
export async function* readChunks(response: Response, maxBytes: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  if (Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel();
    throw new FetchError('response_too_large');
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  let size = 0;
  const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new FetchError('response_too_large');
      for (let offset = 0; offset < value.byteLength; offset += 4096) yield value.subarray(offset, offset + 4096);
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readLimited(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel(); throw new FetchError('response_too_large');
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    // Buffering callers do not need the parser's 4 KiB async-generator slices.
    // Read native chunks directly to avoid a Promise per artificial slice.
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new FetchError('response_too_large');
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {}); reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export async function fetchJson(url: string, fetcher: Fetcher, signal: AbortSignal): Promise<unknown> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const response = await fetcher(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    // workerd supports only manual/follow; reject redirects via the status check.
    redirect: 'manual', signal: deadline,
  });
  if (!response.ok) { await response.body?.cancel(); throw new FetchError(`http_${response.status}`); }
  return JSON.parse(new TextDecoder().decode(await readLimited(response, 1024 * 1024, deadline)));
}
