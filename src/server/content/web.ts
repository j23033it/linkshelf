import { decodeHTML } from 'entities';
import { FetchError, publicUrl, readChunks, readLimited, USER_AGENT, type Fetcher } from './http';
import { MAX_TEXT_LENGTH, type Content } from './types';

export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_PDF_BYTES = 2 * 1024 * 1024;
// Only the single-document overload is needed; retain its generated API types.
export type MarkdownConverter = { toMarkdown: (...args: Parameters<Ai['toMarkdown']>) => ReturnType<Ai['toMarkdown']> };
export const MAX_REDIRECTS = 5;
export const MAX_HTML_EVENTS = 128;
export const MAX_HEAD_CHARS = 8192;
export const MAX_FALLBACK_CHARS = 64 * 1024;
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

// Content-Type is untrusted. Reject image signatures before passing any blob to
// toMarkdown (image conversion can invoke paid models), then require HTML text.
function validateHtml(bytes: Uint8Array, decoder: TextDecoder, decoded?: string | null) {
  const starts = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte);
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (starts(0x89, 0x50, 0x4e, 0x47) || starts(0xff, 0xd8, 0xff)
    || ['GIF87a', 'GIF89a'].includes(ascii(0, 6)) || (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
    || ascii(4, 8) === 'ftyp' || ascii(0, 2) === 'BM' || starts(0, 0, 1, 0) || starts(0, 0, 2, 0)
    || starts(0x49, 0x49, 0x2a, 0) || starts(0x4d, 0x4d, 0, 0x2a)) throw new FetchError('invalid_html');
  // UTF-16 contains legitimate zero bytes; scan decoded code units in that case.
  const text = decoded ?? (decoder.encoding.startsWith('utf-16') ? decoder.decode(bytes) : null);
  for (let i = 0; i < (text?.length ?? bytes.length); i++) {
    const byte = text ? text.charCodeAt(i) : bytes[i];
    if (byte < 32 && ![9, 10, 12, 13].includes(byte) || byte === 127) throw new FetchError('invalid_html');
  }
  const head = (text?.slice(0, 4096) ?? decoder.decode(bytes.subarray(0, 4096)))
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/^\s*<\?xml[^>]*\?>/i, '').trimStart();
  if (!/^(?:<!doctype\s+html\b|<(?:html|head|body|title|meta|link|article|main|section|div|p|h[1-6]|ul|ol|li|table|span|a|script|style|header|nav)\b)/i.test(head)) {
    throw new FetchError('invalid_html');
  }
}

export async function extractHtml(html: string, url: URL): Promise<Content> {
  return extractPage(new Response(html), url);
}

async function extractPage(response: Response, url: URL, signal?: AbortSignal, headOnly = false, eventCap = MAX_HTML_EVENTS): Promise<Content> {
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
    const thumbnails = new Map<string, string>();
    let ignored = 0, inHead = 0, rawText = 0, full = false, events = 0, eventLimit = false, headEnded = false;
    const visit = () => {
      if (++events > eventCap) { full = true; eventLimit = true; }
      return !full;
    };
    const append = (text: string) => {
      if (ignored || full) return;
      if (depth.title) buffers.title += text.slice(0, Math.max(0, 500 - buffers.title.length));
      if (headOnly || inHead || depth.title) return;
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
      if (headEnded) return;
      inHead++; element.onEndTag(() => { inHead--; headEnded = true; if (headOnly) full = true; });
    } }).on('script,style,nav,header,footer,aside,noscript,template,svg,form', { element(element) {
      if (!visit()) return;
      const raw = element.tagName === 'script' || element.tagName === 'style';
      ignored++; if (raw) rawText++;
      element.onEndTag(() => { ignored--; if (raw) rawText--; });
    } }).on('body', { element() { headEnded = true; if (headOnly) full = true; } }).on('meta', { element(element) {
      if (!visit() || ignored || headEnded) return;
      const key = (element.getAttribute('property') ?? element.getAttribute('name') ?? '').toLowerCase();
      if (['og:image:secure_url', 'og:image', 'twitter:image'].includes(key)) {
        const raw = element.getAttribute('content');
        if (raw && !thumbnails.has(key)) {
          try { const image = new URL(raw.trim(), url); if (image.protocol === 'https:' && image.href.length <= 2048) thumbnails.set(key, image.href); } catch { /* Invalid metadata is ignored. */ }
        }
        return;
      }
      if (!['og:title', 'og:site_name', 'author', 'article:author'].includes(key) || metadata.has(key)) return;
      const value = element.getAttribute('content');
      if (value) metadata.set(key, clean(value.slice(0, 1000)));
    } });
    for (const key of ['article', 'main', 'title'] as const) {
      rewriter.on(key, { element(element) {
        if (!visit() || ignored || (key === 'title' && headEnded)) return;
        depth[key]++; element.onEndTag(() => { append('\n\n'); depth[key]--; });
      } });
    }
    rewriter.on('p,div,section,h1,h2,h3,h4,h5,h6,li,blockquote,pre,br,hr,tr', {
      element() { if (visit()) append('\n\n'); },
    }).onDocument({ text(chunk) {
      // Count complete text nodes, rather than charging every UTF-8 streaming
      // fragment against the event cap. Long Japanese paragraphs can reach 30k.
      // Raw/ignored fragments still count, bounding huge scripts/styles.
      if ((ignored || chunk.lastInTextNode) ? visit() : !full) append(chunk.text);
    } });
    let fedHeadBytes = 0;
    let pending: Uint8Array = bytes;
    let afterPrefix = remainder;
    let inputError: unknown;
    const input = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (full || (headOnly && fedHeadBytes >= MAX_HEAD_CHARS)) { await chunks.return(undefined); controller.close(); return; }
          let next: IteratorResult<Uint8Array>;
          if (!pending.length) {
            next = afterPrefix ? { done: false, value: afterPrefix } : await chunks.next();
            afterPrefix = undefined;
            if (!next.done) pending = next.value;
          }
          if (pending.length) {
            const size = Math.min(rawText ? 4096 : PARSER_CHUNK_BYTES, headOnly ? MAX_HEAD_CHARS - fedHeadBytes : Infinity);
            next = { done: false, value: pending.subarray(0, size) };
            pending = pending.subarray(size);
            if (headOnly) fedHeadBytes += next.value.length;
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
      thumbnail: thumbnails.get('og:image:secure_url') ?? thumbnails.get('og:image') ?? thumbnails.get('twitter:image') ?? null,
      sourceTitle: (metadata.get('og:title') || clean(buffers.title) || url.hostname).slice(0, 500),
      siteName: (metadata.get('og:site_name') || url.hostname).slice(0, 300),
      author: (metadata.get('author') || metadata.get('article:author') || '').slice(0, 300) || null,
      text: (clean(buffers.article) || clean(buffers.main) || clean(buffers.body)).slice(0, MAX_TEXT_LENGTH),
      quotes: [], postIds: [], threadPartial: false, images: [], publishedAt: null, warning: eventLimit ? 'html_parse_limit' : null,
    };
  } finally { await chunks.return(undefined); }
}

export async function fetchWeb(input: string, fetcher: Fetcher = fetch, ai?: MarkdownConverter, headOnly = false): Promise<Content> {
  const signal = AbortSignal.timeout(12000);
  let url = publicUrl(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetcher(url.href, {
      redirect: 'manual', signal, headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,application/pdf' },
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
    const isHtml = /^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType);
    const isPdf = /^application\/pdf(?:\s*;|$)/i.test(contentType);
    if (!isHtml && !(isPdf && ai)) {
      await response.body?.cancel();
      let filename = url.pathname.split('/').pop() || url.hostname;
      try { filename = decodeURIComponent(filename); } catch { /* Preserve malformed path as text. */ }
      return { sourceTitle: filename.slice(0, 500), siteName: url.hostname, author: null, text: '',
        quotes: [], postIds: [], threadPartial: false, images: [], publishedAt: null, warning: 'non_html' };
    }
    if (ai) {
      const bytes = await readLimited(response, isPdf ? MAX_PDF_BYTES : MAX_HTML_BYTES, signal);
      const filename = decodeFilename(url);
      // Non-UTF-8 pages must be transcoded. UTF-8 can be uploaded as bytes;
      // decode only a short prefix for metadata/fallback, saving full-page copies.
      const decoder = isHtml ? pageDecoder(bytes.subarray(0, 4096), contentType) : null;
      const html = decoder && decoder.encoding !== 'utf-8' ? decoder.decode(bytes) : null;
      if (isHtml) validateHtml(bytes, decoder!, html);
      const pdfMetadata: Content = { sourceTitle: filename, siteName: url.hostname, author: null, text: '',
          quotes: [], postIds: [], threadPartial: false, images: [], publishedAt: null, warning: null };
      try {
        if (isPdf && new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') throw new FetchError('invalid_pdf');
        const conversion = ai.toMarkdown({ name: isPdf ? 'document.pdf' : 'page.html',
          blob: new Blob([html ?? bytes], { type: isPdf ? 'application/pdf' : 'text/html;charset=utf-8' }) },
        { conversionOptions: {
          html: { hostname: url.href, images: { convert: false, convertOGImage: false, maxConvertedImages: 0 } },
          pdf: { metadata: false, images: { convert: false, maxConvertedImages: 0 } },
        } });
        const result = await withDeadline(conversion, signal);
        if (result.format === 'error' || !result.data?.trim()) throw new FetchError('markdown_failed');
        const head = isHtml ? html?.slice(0, MAX_HEAD_CHARS) ?? decoder!.decode(bytes.subarray(0, MAX_HEAD_CHARS)) : '';
        const metadata = isHtml ? await extractPage(new Response(head), url, undefined, true, 64) : pdfMetadata;
        return { ...metadata, text: result.data.trim().slice(0, MAX_TEXT_LENGTH), warning: null };
      } catch {
        if (isPdf) return { ...pdfMetadata, warning: 'markdown_failed' };
        // Conversion is outside the Worker. Keep the bounded local extractor as
        // a fallback, including when local AI bindings do not simulate this API.
        const fallbackHtml = html?.slice(0, MAX_FALLBACK_CHARS) ?? decoder!.decode(bytes.subarray(0, MAX_FALLBACK_CHARS));
        const fallback = await extractPage(new Response(fallbackHtml), url, undefined, false, 32);
        fallback.warning = fallback.text ? fallback.warning ?? 'markdown_fallback' : 'markdown_failed';
        return fallback;
      }
    }
    const result = await extractPage(response, url, signal, headOnly, headOnly ? 64 : MAX_HTML_EVENTS);
    if (!result.text) result.warning ??= 'empty_content';
    return result;
  }
  throw new FetchError('too_many_redirects');
}

function decodeFilename(url: URL) {
  let name = url.pathname.split('/').pop() || url.hostname;
  try { name = decodeURIComponent(name); } catch { /* Keep the path as text. */ }
  return name.slice(0, 500);
}

async function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
