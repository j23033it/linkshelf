import { decodeHTML } from 'entities';
import { FetchError, publicUrl, readChunks, USER_AGENT, type Fetcher } from './http';
import { MAX_TEXT_LENGTH, type Content } from './types';

export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const MAX_HTML_EVENTS = 256;
const PARSER_CHUNK_BYTES = 512;
const clean = (text: string) => decodeHTML(text).replace(/[\t\r\f ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// Inspect at most 4 KiB. Only real meta attributes declare an encoding; comments,
// quoted attributes and raw-text elements must not masquerade as declarations.
function metaCharset(bytes: Uint8Array) {
  const head = new TextDecoder('windows-1252').decode(bytes);
  const lowerHead = head.toLowerCase();
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(head))) {
    if (!match[2] || match[1]) continue;
    const tag = match[2].toLowerCase();
    if (['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noscript'].includes(tag)) {
      const end = lowerHead.indexOf(`</${tag}`, tags.lastIndex);
      if (end < 0) break;
      tags.lastIndex = end;
    } else if (tag === 'meta') {
      const attrs = new Map<string, string>();
      const attributes = /([^\s=/>]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      attributes.lastIndex = 5; // Skip <meta.
      let attr: RegExpExecArray | null;
      while ((attr = attributes.exec(match[0]))) {
        const name = attr[1].toLowerCase();
        if (!attrs.has(name)) attrs.set(name, attr[2] ?? attr[3] ?? attr[4] ?? '');
      }
      if (attrs.get('charset')) return attrs.get('charset');
      if (attrs.get('http-equiv')?.toLowerCase() === 'content-type') {
        const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(attrs.get('content') ?? '')?.[1];
        if (charset) return charset;
      }
    }
  }
}

function pageDecoder(bytes: Uint8Array, contentType: string) {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  const header = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1];
  try { return new TextDecoder(bom ?? header ?? metaCharset(bytes) ?? 'utf-8'); }
  catch { throw new FetchError('unsupported_charset'); }
}

export async function extractHtml(html: string, url: URL): Promise<Content> {
  return extractPage(new Response(html), url);
}

async function extractPage(response: Response, url: URL, signal?: AbortSignal): Promise<Content> {
  const chunks = readChunks(response, MAX_HTML_BYTES, signal);
  // Collect a fixed prefix even when BOM/meta bytes straddle network chunks.
  const prefix: Uint8Array[] = [];
  let prefixSize = 0;
  let remainder: Uint8Array | undefined;
  try {
    while (prefixSize < 4096) {
      const next = await chunks.next();
      if (next.done) break;
      const take = Math.min(4096 - prefixSize, next.value.length);
      prefix.push(next.value.subarray(0, take)); prefixSize += take;
      if (take < next.value.length) remainder = next.value.subarray(take);
    }
    const bytes = new Uint8Array(prefixSize);
    let offset = 0;
    for (const part of prefix) { bytes.set(part, offset); offset += part.length; }
    const decoder = pageDecoder(bytes, response.headers.get('Content-Type') ?? '');
    const encoder = new TextEncoder();
    const buffers = { body: '', article: '', main: '', title: '' };
    const depth = { article: 0, main: 0, title: 0 };
    const metadata = new Map<string, string>();
    let ignored = 0, inHead = 0, rawText = 0, full = false, events = 0, eventLimit = false;
    const visit = () => {
      if (++events > MAX_HTML_EVENTS) { full = true; eventLimit = true; }
      return !full;
    };
    const append = (text: string) => {
      if (ignored || full) return;
      if (depth.title) buffers.title += text.slice(0, Math.max(0, 500 - buffers.title.length));
      if (inHead || depth.title) return;
      for (const key of ['body', 'main', 'article'] as const) {
        if (key !== 'body' && !depth[key]) continue;
        if (!buffers[key] && text === '\n\n') continue;
        buffers[key] += text.slice(0, MAX_TEXT_LENGTH - buffers[key].length);
      }
      const selected = buffers.article || buffers.main || buffers.body;
      full = selected.length >= MAX_TEXT_LENGTH;
    };
    // One parser pass, no DOM and no rewritten HTML string. Excluded descendants
    // still receive parser events but do no buffering or entity/whitespace work.
    const rewriter = new HTMLRewriter().on('head', { element(element) {
      if (!visit()) return;
      inHead++; element.onEndTag(() => { inHead--; });
    } }).on('script,style,nav,header,footer,aside,noscript,template,svg,form', { element(element) {
      if (!visit()) return;
      const raw = element.tagName === 'script' || element.tagName === 'style';
      ignored++; if (raw) rawText++;
      element.onEndTag(() => { ignored--; if (raw) rawText--; });
    } }).on('meta', { element(element) {
      if (!visit() || ignored) return;
      const key = (element.getAttribute('property') ?? element.getAttribute('name') ?? '').toLowerCase();
      if (!['og:title', 'og:site_name', 'author', 'article:author'].includes(key) || metadata.has(key)) return;
      const value = element.getAttribute('content');
      if (value) metadata.set(key, clean(value.slice(0, 1000)));
    } });
    for (const key of ['article', 'main', 'title'] as const) {
      rewriter.on(key, { element(element) {
        if (!visit() || ignored) return;
        depth[key]++; element.onEndTag(() => { append('\n\n'); depth[key]--; });
      } });
    }
    rewriter.on('p,div,section,h1,h2,h3,h4,h5,h6,li,blockquote,pre,br,hr,tr', {
      element() { if (visit()) append('\n\n'); },
    }).onDocument({ text(chunk) { if (visit()) append(chunk.text); } });
    let pending: Uint8Array = bytes;
    let afterPrefix = remainder;
    let inputError: unknown;
    const input = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (full) { await chunks.return(undefined); controller.close(); return; }
          let next: IteratorResult<Uint8Array>;
          if (!pending.length) {
            next = afterPrefix ? { done: false, value: afterPrefix } : await chunks.next();
            afterPrefix = undefined;
            if (!next.done) pending = next.value;
          }
          if (pending.length) {
            const size = rawText ? 4096 : PARSER_CHUNK_BYTES;
            next = { done: false, value: pending.subarray(0, size) };
            pending = pending.subarray(size);
          } else next = { done: true, value: undefined };
          if (next.done) {
            const tail = decoder.decode();
            if (tail) controller.enqueue(encoder.encode(tail));
            controller.close();
          } else controller.enqueue(decoder.encoding === 'utf-8' ? next.value
            : encoder.encode(decoder.decode(next.value, { stream: true })));
        } catch (error) {
          // HTMLRewriter otherwise reports input-stream rejection as an uncaught
          // promise in workerd. Finish its stream, then propagate the fetch error.
          inputError = error; controller.close();
        }
      },
      async cancel() { await chunks.return(undefined); },
    }, { highWaterMark: 0 });
    // Let the runtime drain parser output natively. A JS read() loop creates a
    // promise for every emitted token, dwarfing parsing CPU on dense markup.
    // This bounded byte buffer is discarded; no rewritten HTML string is built.
    await rewriter.transform(new Response(input)).arrayBuffer();
    if (inputError) throw inputError;
    return {
      sourceTitle: (metadata.get('og:title') || clean(buffers.title) || url.hostname).slice(0, 500),
      siteName: (metadata.get('og:site_name') || url.hostname).slice(0, 300),
      author: (metadata.get('author') || metadata.get('article:author') || '').slice(0, 300) || null,
      text: (clean(buffers.article) || clean(buffers.main) || clean(buffers.body)).slice(0, MAX_TEXT_LENGTH),
      quotes: [], postIds: [], threadPartial: false, images: [], publishedAt: null, warning: eventLimit ? 'html_parse_limit' : null,
    };
  } finally { await chunks.return(undefined); }
}

export async function fetchWeb(input: string, fetcher: Fetcher = fetch): Promise<Content> {
  const signal = AbortSignal.timeout(12000);
  let url = publicUrl(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetcher(url.href, {
      redirect: 'manual', signal, headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('Location');
      if (!location) throw new FetchError('redirect_without_location');
      if (redirects === MAX_REDIRECTS) throw new FetchError('too_many_redirects');
      url = publicUrl(new URL(location, url).href);
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new FetchError(`http_${response.status}`); }
    const contentType = response.headers.get('Content-Type') ?? '';
    if (!/^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType)) {
      await response.body?.cancel();
      let filename = url.pathname.split('/').pop() || url.hostname;
      try { filename = decodeURIComponent(filename); } catch { /* Preserve malformed path as text. */ }
      return { sourceTitle: filename.slice(0, 500), siteName: url.hostname, author: null, text: '',
        quotes: [], postIds: [], threadPartial: false, images: [], publishedAt: null, warning: 'non_html' };
    }
    const result = await extractPage(response, url, signal);
    if (!result.text) result.warning ??= 'empty_content';
    return result;
  }
  throw new FetchError('too_many_redirects');
}
