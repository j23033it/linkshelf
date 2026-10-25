import { isXHost, normalizeUrl } from '../../shared/url';
import { FetchError, type Fetcher } from './http';
import { fetchWeb } from './web';
import { fetchX } from './x';

// Reusable by the stage-3 Cron. Reclaim stale work if waitUntil was interrupted.
export const MAX_FETCH_ATTEMPTS = 3;
export async function fetchItemContent(db: D1Database, itemId: string, fetcher: Fetcher = fetch): Promise<void> {
  const now = Date.now();
  await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error='fetch_attempts_exhausted'
    WHERE id=? AND fetch_attempts>=? AND fetch_status!='done'
    AND (fetch_error IS NULL OR fetch_error!='unsupported_x_url')
    AND (fetch_status!='fetching' OR fetch_attempted_at IS NULL OR fetch_attempted_at<?)`)
    .bind(itemId, MAX_FETCH_ATTEMPTS, now - 60_000).run();
  const item = await db.prepare(`UPDATE items SET fetch_status='fetching', fetch_attempts=fetch_attempts+1,
    fetch_attempted_at=?,fetch_error=NULL WHERE id=?
    AND fetch_attempts<? AND (fetch_error IS NULL OR fetch_error!='unsupported_x_url')
    AND (fetch_status != 'fetching' OR fetch_attempted_at IS NULL OR fetch_attempted_at < ?)
    RETURNING canonical_url`).bind(now, itemId, MAX_FETCH_ATTEMPTS, now - 60_000).first<{ canonical_url: string }>();
  if (!item) return;
  try {
    const url = normalizeUrl(item.canonical_url);
    if (url.kind === 'web' && isXHost(new URL(url.canonicalUrl).hostname)) throw new FetchError('unsupported_x_url');
    const content = url.kind === 'x' ? await fetchX(url.postId!, fetcher) : await fetchWeb(url.canonicalUrl, fetcher);
    await db.prepare(`UPDATE items SET source_title=?,author=?,site_name=?,content_text=?,quoted_content=?,
      thread_post_ids=?,thread_partial=?,image_urls=?,published_at=?,fetch_status=?,fetch_error=?,fetched_at=?
      WHERE id=? AND fetch_attempted_at=?`)
      .bind(content.sourceTitle, content.author, content.siteName, content.text || null,
        content.quotes.length ? JSON.stringify(content.quotes) : null,
        JSON.stringify(content.postIds), Number(content.threadPartial), JSON.stringify(content.images), content.publishedAt,
        content.text ? 'done' : 'failed', content.warning, content.text ? Date.now() : null, itemId, now).run();
    // Stage 3: after a successful fetch, start AI processing here. items.status
    // stays 'pending' throughout content retrieval; no AI calls are made yet.
  } catch (error) {
    // Only persist controlled reason codes, never arbitrary response bodies/URLs.
    const reason = error instanceof FetchError ? error.message : error instanceof DOMException
      && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'fetch_failed';
    await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error=? WHERE id=? AND fetch_attempted_at=?`)
      .bind(reason.slice(0, 500), itemId, now).run();
  }
}
