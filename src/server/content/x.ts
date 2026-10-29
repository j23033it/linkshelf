import { decodeHTML } from 'entities';
import { dedupeKey, normalizeUrl } from '../../shared/url';
import { fetchJson, FetchError, type Fetcher } from './http';
import { MAX_TEXT_LENGTH, type Content, type Quote, type LinkCard } from './types';
import { FxCooldownError } from './x-cooldown';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const string = (value: unknown) => typeof value === 'string' ? value : '';
const id = (value: unknown) => /^\d{1,20}$/.test(string(value)) ? string(value) : '';
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const imageUrls = (values: unknown[]) => [...new Set(values.map(string).filter(url => url.length <= 8192 && /^https:\/\//.test(url)))].slice(0, 100);
interface Post {
  id: string; text: string; authorId: string; name: string; handle: string;
  urls: string[]; card: LinkCard | null; parentId: string; parentHandle: string; images: string[]; publishedAt: number | null;
  quote: Quote | null; quoteId: string; quoteMissing: boolean; replyMissing: boolean; truncated: boolean;
}
function timestamp(epoch: unknown, date: unknown) {
  const value = typeof epoch === 'number' ? epoch * 1000 : Date.parse(string(date));
  return Number.isFinite(value) ? value : null;
}
function parsePost(value: unknown, provider: 'fx' | 'vx' | 'syndication', includeQuote = true): Post | null {
  const row = object(value), author = object(row.author ?? row.user), reply = object(row.replying_to);
  const postId = id(row.id ?? row.tweetID ?? row.id_str);
  const handle = string(author.screen_name ?? row.user_screen_name);
  const name = string(author.name ?? row.user_name) || handle;
  const text = string(row.text);
  if (!postId || !handle || !name || (!text && !row.media && !row.mediaURLs && !row.photos)) return null;
  const media = object(row.media);
  const photos = provider === 'vx'
    ? list(row.media_extended).filter(v => object(v).type === 'image').map(v => object(v).url)
    : list(media.photos ?? row.photos).map(v => object(v).url);
  const quoteValue = row.quote ?? row.qrt ?? row.quoted_tweet;
  const quoted = includeQuote ? parsePost(quoteValue, provider, false) : null;
  const parentId = id(reply.status ?? row.replyingToID ?? row.in_reply_to_status_id_str);
  return {
    urls: [ ...list(object(row.raw_text).facets).map(v => object(v).expanded_url ?? object(v).replacement),
      ...list(object(row.entities).urls).map(v => object(v).expanded_url),
      ...list(object(row.raw_text).facets).map(v => object(v).url),
      ...(text.match(/https?:\/\/[^\s<>"']+/g) ?? []) ].map(string).filter(Boolean),
    card: provider === 'fx' && string(object(row.card).url) ? { url: string(object(row.card).url), title: string(object(row.card).title), description: string(object(row.card).description), domain: string(object(row.card).domain) } : null,
    id: postId, text: decodeHTML(text.slice(0, MAX_TEXT_LENGTH + 1)).slice(0, MAX_TEXT_LENGTH),
    truncated: text.length > MAX_TEXT_LENGTH || !!quoted?.truncated, authorId: id(author.id ?? author.id_str), name: name.slice(0, 300), handle: handle.slice(0, 100),
    parentId, parentHandle: string(reply.screen_name ?? row.replyingTo ?? row.in_reply_to_screen_name),
    images: imageUrls(photos), publishedAt: timestamp(row.created_timestamp ?? row.date_epoch, row.created_at ?? row.date),
    quoteId: id(object(quoteValue).id ?? object(quoteValue).tweetID ?? object(quoteValue).id_str),
    quote: quoted ? { post_id: quoted.id, url: `https://x.com/i/status/${quoted.id}`,
      author: { name: quoted.name, screen_name: quoted.handle }, text: quoted.text } : null,
    quoteMissing: includeQuote && !!quoteValue && !quoted,
    replyMissing: !!(provider === 'fx' ? row.replying_to : provider === 'vx'
      ? row.replyingToID : row.in_reply_to_status_id_str) && !parentId,
  };
}
const sameLink = (a: string, b: string) => {
  try { return dedupeKey(normalizeUrl(a).canonicalUrl) === dedupeKey(normalizeUrl(b).canonicalUrl); } catch { return false; }
};
const sameAuthor = (a: Post, b: Post) => a.authorId && b.authorId
  ? a.authorId === b.authorId : a.handle.toLowerCase() === b.handle.toLowerCase();
const externalReply = (post: Post) => !!post.parentHandle && post.parentHandle.toLowerCase() !== post.handle.toLowerCase();
const byId = (a: Post, b: Post) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0;

// Keep only the connected self-reply chain containing the saved post. Matching
// authors alone is insufficient: unrelated posts and branches must not leak in.
export function connectThread(saved: Post, posts: Map<string, Post>) {
  const chain = [saved], seen = new Set([saved.id]);
  const children = new Map<string, Post[]>();
  for (const post of posts.values()) {
    if (!post.parentId || !sameAuthor(saved, post) || externalReply(post)) continue;
    const siblings = children.get(post.parentId) ?? [];
    siblings.push(post); children.set(post.parentId, siblings);
  }
  let partial = false;
  while (chain[0].parentId && !externalReply(chain[0])) {
    const parent = posts.get(chain[0].parentId);
    if (!parent || !sameAuthor(saved, parent) || seen.has(parent.id)) { partial = true; break; }
    chain.unshift(parent); seen.add(parent.id);
  }
  while (true) {
    const next = (children.get(chain.at(-1)!.id) ?? []).filter(post => !seen.has(post.id)).sort(byId);
    if (!next.length) break;
    if (next.length > 1) partial = true;
    chain.push(next[0]); seen.add(next[0].id);
  }
  return { chain, partial };
}

export const MAX_THREAD_CALLS = 4;
export const MAX_ANCESTOR_CALLS = 4;
export const MAX_THREAD_POSTS = 256;
export async function fetchX(postId: string, fetcher: Fetcher = fetch): Promise<Content> {
  const signal = AbortSignal.timeout(24000);
  let saved: Post | null = null;
  let provider: 'fx' | 'vx' | 'syndication' = 'fx';
  const errors: string[] = [];
  for (const candidate of [
    { provider: 'fx' as const, url: `https://api.fxtwitter.com/2/status/${postId}` },
    { provider: 'vx' as const, url: `https://api.vxtwitter.com/i/status/${postId}` },
    { provider: 'syndication' as const, url: `https://cdn.syndication.twimg.com/tweet-result?id=${postId}&lang=en&token=0` },
  ]) {
    try {
      const json = await fetchJson(candidate.url, fetcher, signal);
      saved = parsePost(candidate.provider === 'fx' ? object(json).status : json, candidate.provider);
      if (!saved || saved.id !== postId) throw new FetchError('invalid_response');
      provider = candidate.provider;
      break;
    } catch (error) {
      if (error instanceof FxCooldownError) throw error;
      saved = null; errors.push(`${candidate.provider}:${error instanceof FetchError ? error.message : 'request_failed'}`);
    }
  }
  if (!saved) throw new FetchError(errors.join(';'));
  const posts = new Map([[saved.id, saved]]);
  let partial = provider !== 'fx';
  let cursor = saved.id;
  const cursors = new Set<string>();
  for (let count = 0; count < MAX_THREAD_CALLS; count++) {
    if (cursors.has(cursor)) break;
    cursors.add(cursor);
    try {
      const json = object(await fetchJson(`https://api.fxtwitter.com/2/thread/${cursor}`, fetcher, signal));
      if (json.code !== 200 || !Array.isArray(json.thread)) throw new FetchError('invalid_thread');
      for (const value of [json.status, ...json.thread]) {
        const row = object(value), author = object(row.author);
        if (posts.has(id(row.id))) continue;
        // Discard known foreign authors before decoding long text/quotes/media.
        const authorId = id(author.id ?? author.id_str), handle = string(author.screen_name);
        if (saved.authorId && authorId ? saved.authorId !== authorId
          : handle && saved.handle.toLowerCase() !== handle.toLowerCase()) continue;
        if (posts.size >= MAX_THREAD_POSTS) { partial = true; break; }
        const post = parsePost(value, 'fx');
        if (!post) { partial = true; continue; } // Unavailable/tombstone entries.
        if (!sameAuthor(saved, post)) continue;
        if (!posts.has(post.id)) posts.set(post.id, post);
      }
      const { chain } = connectThread(saved, posts);
      const last = chain.at(-1)!.id;
      if (last === cursor) break;
      cursor = last;
      if (count === MAX_THREAD_CALLS - 1) partial = true;
    } catch (error) { if (error instanceof FxCooldownError) throw error; partial = true; break; }
  }
  // A middle-of-thread save can have missing ancestors even after /2/thread.
  for (let count = 0; count < MAX_ANCESTOR_CALLS; count++) {
    const first = connectThread(saved, posts).chain[0];
    if (!first.parentId || externalReply(first) || posts.has(first.parentId)) break;
    try {
      const json = object(await fetchJson(`https://api.fxtwitter.com/2/status/${first.parentId}`, fetcher, signal));
      const parent = parsePost(json.status, 'fx');
      if (!parent || parent.id !== first.parentId || !sameAuthor(saved, parent)) { partial = true; break; }
      posts.set(parent.id, parent);
    } catch (error) { if (error instanceof FxCooldownError) throw error; partial = true; break; }
  }
  const connected = connectThread(saved, posts), chain = connected.chain;
  partial ||= connected.partial || chain.some(post => post.replyMissing || post.truncated);
  let text = '';
  for (const post of chain) {
    const separator = text ? '\n\n' : '';
    const remaining = MAX_TEXT_LENGTH - text.length;
    if (separator.length + post.text.length > remaining) partial = true;
    text += (separator + post.text).slice(0, remaining);
  }
  const first = chain[0];
  let quoteBudget = MAX_TEXT_LENGTH;
  const quotes = [...new Map(chain.flatMap(post => post.quote ? [[post.quote.post_id, post.quote] as const] : [])).values()]
    .slice(0, 100).flatMap(quote => {
      if (quoteBudget <= 0) { partial = true; return []; }
      const text = quote.text.slice(0, quoteBudget);
      if (text.length < quote.text.length) partial = true;
      quoteBudget -= text.length;
      return [{ ...quote, text }];
    });
  return { sourceTitle: (first.text || `@${first.handle}`).slice(0, 150), author: `${first.name} (@${first.handle})`,
    siteName: 'X', text: text.slice(0, MAX_TEXT_LENGTH), quotes, quoteIds: chain.flatMap(post => post.quoteId ? [post.quoteId] : []), refUrls: chain.flatMap(post => post.urls), links: chain.flatMap(post => post.urls.map(url => ({ url, title: post.card && sameLink(post.card.url, url) ? post.card.title : '', description: post.card && sameLink(post.card.url, url) ? post.card.description : '', domain: post.card && sameLink(post.card.url, url) ? post.card.domain : '' }))), postIds: chain.map(post => post.id), threadPartial: partial,
    images: imageUrls(chain.flatMap(post => post.images)), publishedAt: first.publishedAt,
    warning: provider === 'syndication' ? 'syndication_may_truncate' : chain.some(post => post.quoteMissing) ? 'quote_unavailable' : null };
}
