import { readLimited, type Fetcher } from '../content/http';

const MAX_IMAGE_BYTES = 200 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 512 * 1024;
export const IMAGE_INPUT_TOKEN_ESTIMATE = 1500;

function imageUrls(stored: string | null | undefined): string[] {
  let values: unknown;
  try { values = JSON.parse(stored ?? '[]'); } catch { return []; }
  if (!Array.isArray(values)) return [];
  const urls = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.username || url.password || url.port) continue;
      const match = /^\/media\/([a-zA-Z0-9_-]+)(?:\.(jpg|jpeg|png|webp))?$/.exec(url.pathname);
      if (!match) continue;
      urls.add(`https://pbs.twimg.com/media/${match[1]}?format=jpg&name=small`);
      if (urls.size === 4) break;
    } catch { /* Ignore malformed stored URLs. */ }
  }
  return [...urls];
}

function mime(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)) return 'image/png';
  if (bytes.length >= 12 && [82, 73, 70, 70].every((value, i) => bytes[i] === value)
    && [87, 69, 66, 80].every((value, i) => bytes[i + 8] === value)) return 'image/webp';
  return null;
}

function base64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (native) return native.call(bytes);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

export async function fetchImages(stored: string | null | undefined, fetcher: Fetcher): Promise<string[]> {
  const urls = imageUrls(stored);
  if (!urls.length) return [];
  const signal = AbortSignal.timeout(5000);
  const results = await Promise.all(urls.map(async url => {
    try {
      signal.throwIfAborted();
      const response = await fetcher(url, { redirect: 'manual', credentials: 'omit', signal });
      if (!response.ok) { await response.body?.cancel(); return null; }
      const bytes = await readLimited(response, MAX_IMAGE_BYTES, signal);
      const type = mime(bytes);
      return type ? { bytes, type } : null;
    } catch { return null; }
  }));
  const images: string[] = [];
  let total = 0;
  for (const result of results) {
    if (!result || total + result.bytes.byteLength > MAX_TOTAL_IMAGE_BYTES) continue;
    total += result.bytes.byteLength;
    images.push(`data:${result.type};base64,${base64(result.bytes)}`);
  }
  return images;
}
