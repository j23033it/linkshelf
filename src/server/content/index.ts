import { dedupeKey, isXHost, normalizeUrl } from '../../shared/url';
import { FetchError, type Fetcher } from './http';
import { fetchWeb, type MarkdownConverter } from './web';
import { fetchX } from './x';
import type { JobResult } from '../types';
import { FxCooldownError, withFxCooldown } from './x-cooldown';
import { mergeItems } from '../dedupe';

export const MAX_FETCH_ATTEMPTS = 3;
export const FETCH_LEASE_MS = 60_000;
function retryable(reason: string) {
  // X retrieval combines controlled failures from its three fallback providers.
  // Their outage/invalid-response combinations can recover on a later attempt.
  if (reason.startsWith('fx:')) return true;
  const status = /^http_(\d+)$/.exec(reason);
  if (status) return [408, 425, 429].includes(Number(status[1])) || Number(status[1]) >= 500;
  return ['timeout', 'fetch_failed', 'markdown_failed', 'empty_content'].includes(reason);
}
async function linkedPages(db: D1Database, itemId: string, links: NonNullable<import('./types').Content['links']>, fetcher: Fetcher, ai?: MarkdownConverter) {
  const candidates = new Map<string, { url: string; title: string; description: string; domain: string }>();
  for (const link of links) {
    try {
      const normalized = normalizeUrl(link.url), parsed = new URL(normalized.canonicalUrl), host = parsed.hostname.toLowerCase().replace(/\.$/, '');
      if (isXHost(host) || /(^|\.)(x\.com|twitter\.com|t\.co|twimg\.com)$/.test(host) || /\.(?:jpe?g|png|gif|webp|avif|mp4|mov|webm)$/i.test(parsed.pathname)) continue;
      const key = dedupeKey(normalized.canonicalUrl);
      const existing = candidates.get(key);
      if (!existing) candidates.set(key, { ...link, url: normalized.canonicalUrl });
      else { existing.title ||= link.title; existing.description ||= link.description; existing.domain ||= link.domain; }
    } catch { /* Ignore invalid URLs. */ }
  }
  if (!candidates.size) return null;
  const keys = JSON.stringify([...candidates.keys()]);
  const saved = await db.prepare(`SELECT dedupe_key FROM items WHERE id<>? AND dedupe_key IN (SELECT value FROM json_each(?))
    UNION SELECT dedupe_key FROM item_keys WHERE item_id<>? AND dedupe_key IN (SELECT value FROM json_each(?))`)
    .bind(itemId, keys, itemId, keys).all<{ dedupe_key: string }>();
  const excluded = new Set(saved.results.map(row => row.dedupe_key));
  const selected = [...candidates].filter(([key]) => !excluded.has(key)).slice(0, 2);
  const pages = await Promise.all(selected.map(async ([, link]) => {
    let page: import('./types').Content | undefined;
    try { page = await fetchWeb(link.url, fetcher, ai); } catch { /* A linked page cannot fail the item. */ }
    const text = (page?.text ?? '').slice(0, 8000);
    const title = (text ? page?.sourceTitle || link.title : link.title).slice(0, 500);
    const site = (text ? page?.siteName || link.domain : link.domain).slice(0, 300);
    const description = link.description.slice(0, 1000);
    return text || title || site || description ? { url: link.url.slice(0, 8192), title, site, description, text } : null;
  }));
  const present = pages.filter(page => page !== null);
  let budget = 30_000;
  for (const page of present) { page.text = page.text.slice(0, budget); budget -= page.text.length; }
  return present.length ? JSON.stringify(present) : null;
}

export async function fetchItemContent(db: D1Database, itemId: string, fetcher: Fetcher = fetch, ai?: MarkdownConverter): Promise<JobResult | { retryAfterSeconds: number }> {
  const now = Date.now();
  await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error='fetch_attempts_exhausted'
    WHERE id=? AND fetch_attempts>=? AND fetch_status!='done'
    AND (fetch_error IS NULL OR fetch_error!='unsupported_x_url')
    AND (fetch_status!='fetching' OR fetch_attempted_at IS NULL OR fetch_attempted_at<?)`)
    .bind(itemId, MAX_FETCH_ATTEMPTS, now - FETCH_LEASE_MS).run();
  const item = await db.prepare(`UPDATE items SET fetch_status='fetching', fetch_attempts=fetch_attempts+1,
    fetch_attempted_at=?,fetch_error=NULL WHERE id=?
    AND fetch_status!='done' AND fetch_retryable=1 AND fetch_attempts<? AND (fetch_error IS NULL OR fetch_error!='unsupported_x_url')
    AND (fetch_status != 'fetching' OR fetch_attempted_at IS NULL OR fetch_attempted_at < ?)
    RETURNING canonical_url,fetch_attempts,source,kind,content_text`).bind(now, itemId, MAX_FETCH_ATTEMPTS, now - FETCH_LEASE_MS)
    .first<{ canonical_url: string; fetch_attempts: number; source: string; kind: string; content_text: string | null }>();
  if (!item) return 'skip';
  const fallback = item.source === 'karakeep' && item.kind === 'x' ? item.content_text?.trim() : null;
  const useFallback = async () => {
    const result = await db.prepare(`UPDATE items SET fetch_status='done',fetch_error='karakeep_description_fallback',
      fetched_at=?,fetch_retryable=0,thread_partial=1,job_enqueued_at=NULL WHERE id=? AND fetch_attempted_at=? AND fetch_status='failed'
      AND source='karakeep' AND kind='x' AND length(trim(content_text))>0`)
      .bind(Date.now(), itemId, now).run();
    return result.meta.changes ? 'done' as const : 'failed' as const;
  };
  try {
    const url = normalizeUrl(item.canonical_url);
    if (url.kind === 'web' && isXHost(new URL(url.canonicalUrl).hostname)) throw new FetchError('unsupported_x_url');
    const content = url.kind === 'x' ? await fetchX(url.postId!, withFxCooldown(db, fetcher)) : await fetchWeb(url.canonicalUrl, fetcher, ai);
    const willRetry = !content.text && retryable(content.warning ?? 'empty_content') && item.fetch_attempts < MAX_FETCH_ATTEMPTS;
    const own = new Set(content.postIds.map(id => `x:${id.replace(/^0+/, '')}`));
    const refs = new Set<string>();
    if (url.kind === 'x') {
      for (const postId of content.quoteIds ?? content.quotes.map(quote => quote.post_id)) {
        if (/^\d{1,20}$/.test(postId) && !/^0+$/.test(postId)) refs.add(`x:${BigInt(postId)}`);
      }
      for (const raw of content.refUrls ?? []) {
        try {
          const normalized = normalizeUrl(raw);
          if (new URL(normalized.canonicalUrl).hostname.toLowerCase().replace(/^www\./, '') === 't.co') continue;
          refs.add(dedupeKey(normalized.canonicalUrl));
        } catch { /* Ignore invalid links. */ }
      }
    }
    const filteredRefs = [...refs].filter(key => !own.has(key));
    if (filteredRefs.length > 100) {
      await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error='too_many_refs',fetch_retryable=0,job_enqueued_at=NULL WHERE id=? AND fetch_attempted_at=? AND fetch_status='fetching'`).bind(itemId, now).run();
      return 'failed';
    }
    const linked = url.kind === 'x' && content.text ? await linkedPages(db, itemId, content.links ?? [], fetcher, ai) : null;
    const refKeys = JSON.stringify(filteredRefs);
    const postIds = JSON.stringify(content.postIds);
    const saved = await db.batch([db.prepare(`UPDATE items SET source_title=?,author=?,site_name=?,content_text=?,quoted_content=?,linked_content=?,
      thread_post_ids=?,thread_partial=?,image_urls=?,published_at=?,fetch_status=?,fetch_error=?,fetched_at=?,fetch_retryable=?,
      thumbnail_url=CASE WHEN kind='web' AND ? THEN ? ELSE thumbnail_url END,
      thumbnail_checked_at=CASE WHEN kind='web' AND ? THEN ? ELSE thumbnail_checked_at END,
      job_enqueued_at=CASE WHEN ? THEN job_enqueued_at ELSE NULL END
      WHERE id=? AND fetch_attempted_at=? AND fetch_status='fetching'`)
      .bind(content.sourceTitle, content.author, content.siteName, content.text || fallback || null,
        content.quotes.length ? JSON.stringify(content.quotes) : null, linked,
        JSON.stringify(content.postIds), Number(content.threadPartial), JSON.stringify(content.images), content.publishedAt,
        content.text ? 'done' : 'failed', content.warning, content.text ? Date.now() : null,
        Number(!!content.text || retryable(content.warning ?? 'empty_content')), Number(!!content.text), content.thumbnail ?? null, Number(!!content.text), Date.now(), Number(willRetry), itemId, now),
      db.prepare(`INSERT OR IGNORE INTO item_posts(post_id,item_id)
        SELECT value,? FROM json_each(?) WHERE EXISTS(SELECT 1 FROM items WHERE id=? AND fetch_attempted_at=? AND fetch_status='done')`)
        .bind(itemId, postIds, itemId, now),
      db.prepare(`INSERT OR IGNORE INTO item_refs(ref_key,item_id)
        SELECT value,? FROM json_each(?) WHERE EXISTS(SELECT 1 FROM items WHERE id=? AND fetch_attempted_at=? AND fetch_status='done')`)
        .bind(itemId, refKeys, itemId, now),
      db.prepare(`UPDATE items SET quote_target_id=(SELECT i.id FROM items i WHERE i.id<>? AND (
        i.dedupe_key IN (SELECT value FROM json_each(?)) OR i.id IN (SELECT item_id FROM item_keys WHERE dedupe_key IN (SELECT value FROM json_each(?)))
        OR i.id IN (SELECT item_id FROM item_refs WHERE ref_key IN (SELECT value FROM json_each(?)))
        OR i.id IN (SELECT item_id FROM item_posts WHERE 'x:'||post_id IN (SELECT value FROM json_each(?)))
        ) AND NOT EXISTS (
          WITH RECURSIVE chain(id) AS (SELECT i.id UNION
            SELECT next.quote_target_id FROM chain JOIN items next ON next.id=chain.id
            WHERE next.quote_target_id IS NOT NULL)
          SELECT 1 FROM chain WHERE id=?
        ) ORDER BY (i.quote_target_id IS NULL) DESC,(i.status='done') DESC,i.created_at,i.id LIMIT 1)
        WHERE id=? AND fetch_attempted_at=? AND fetch_status='done' AND quote_target_id IS NULL AND status IN ('pending','failed') AND ai_claim_id IS NULL AND processed_at IS NULL`)
        .bind(itemId, refKeys, refKeys, refKeys, refKeys, itemId, itemId, now),
    ]);
    if (!content.text) return willRetry ? 'retry' : fallback ? await useFallback() : 'failed';
    if (saved[0].meta.changes && url.kind === 'x' && content.postIds.length) {
      const others = await db.prepare(`SELECT DISTINCT item_id FROM item_posts
        WHERE post_id IN (SELECT value FROM json_each(?)) AND item_id<>?`).bind(postIds, itemId).all<{ item_id: string }>();
      if (others.results.length) {
        const merged = await mergeItems(db, [itemId, ...others.results.map(row => row.item_id)]);
        // A duplicate that cannot be merged yet (in-flight claim or fetch) must
        // not be sent to AI: the survivor owns the work after a later sweep.
        if (!merged) return 'deferred';
        if (merged.kept !== itemId) return 'merged';
      }
    }
    return 'done';
  } catch (error) {
    if (error instanceof FxCooldownError) {
      // Backpressure is not an item failure. Refund the claim's attempt and keep
      // the imported backup intact; neither fallback providers nor AI run here.
      await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error='fx_cooldown',fetch_attempts=fetch_attempts-1
        WHERE id=? AND fetch_attempted_at=? AND fetch_status='fetching'`).bind(itemId, now).run();
      return { retryAfterSeconds: Math.max(1, Math.min(86400, Math.ceil((error.until - Date.now()) / 1000))) };
    }
    // Only persist controlled reason codes, never arbitrary response bodies/URLs.
    const reason = error instanceof FetchError ? error.message : error instanceof DOMException
      && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'fetch_failed';
    await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error=?,fetch_retryable=? WHERE id=? AND fetch_attempted_at=? AND fetch_status='fetching'`)
      .bind(reason.slice(0, 500), Number(retryable(reason)), itemId, now).run();
    return retryable(reason) && item.fetch_attempts < MAX_FETCH_ATTEMPTS ? 'retry' : fallback ? await useFallback() : 'failed';
  }
}

export async function recoverFetching(db: D1Database, now = Date.now(), limit = 100): Promise<void> {
  await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error=CASE WHEN fetch_attempts>=3 THEN 'fetch_attempts_exhausted' ELSE 'fetch_interrupted' END,
    job_enqueued_at=NULL WHERE id IN (SELECT id FROM items WHERE fetch_status='fetching'
      AND (fetch_attempted_at IS NULL OR fetch_attempted_at<?) ORDER BY fetch_attempted_at LIMIT ?)`)
    .bind(now - FETCH_LEASE_MS, limit).run();
  // Also finish a final interrupted attempt without losing the imported backup.
  await db.prepare(`UPDATE items SET fetch_status='done',fetch_error='karakeep_description_fallback',
    fetched_at=?,fetch_retryable=0,thread_partial=1,job_enqueued_at=NULL WHERE id IN (
      SELECT id FROM items WHERE source='karakeep' AND kind='x' AND fetch_status='failed'
      AND (fetch_attempts>=3 OR fetch_retryable=0) AND length(trim(content_text))>0 LIMIT ?)`)
    .bind(now, limit).run();
}
