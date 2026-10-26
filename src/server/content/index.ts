import { isXHost, normalizeUrl } from '../../shared/url';
import { FetchError, type Fetcher } from './http';
import { fetchWeb, type MarkdownConverter } from './web';
import { fetchX } from './x';
import type { JobResult } from '../types';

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
export async function fetchItemContent(db: D1Database, itemId: string, fetcher: Fetcher = fetch, ai?: MarkdownConverter): Promise<JobResult> {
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
    RETURNING canonical_url,fetch_attempts`).bind(now, itemId, MAX_FETCH_ATTEMPTS, now - FETCH_LEASE_MS).first<{ canonical_url: string; fetch_attempts: number }>();
  if (!item) return 'skip';
  try {
    const url = normalizeUrl(item.canonical_url);
    if (url.kind === 'web' && isXHost(new URL(url.canonicalUrl).hostname)) throw new FetchError('unsupported_x_url');
    const content = url.kind === 'x' ? await fetchX(url.postId!, fetcher) : await fetchWeb(url.canonicalUrl, fetcher, ai);
    const willRetry = !content.text && retryable(content.warning ?? 'empty_content') && item.fetch_attempts < MAX_FETCH_ATTEMPTS;
    await db.prepare(`UPDATE items SET source_title=?,author=?,site_name=?,content_text=?,quoted_content=?,
      thread_post_ids=?,thread_partial=?,image_urls=?,published_at=?,fetch_status=?,fetch_error=?,fetched_at=?,fetch_retryable=?,
      job_enqueued_at=CASE WHEN ? THEN job_enqueued_at ELSE NULL END
      WHERE id=? AND fetch_attempted_at=? AND fetch_status='fetching'`)
      .bind(content.sourceTitle, content.author, content.siteName, content.text || null,
        content.quotes.length ? JSON.stringify(content.quotes) : null,
        JSON.stringify(content.postIds), Number(content.threadPartial), JSON.stringify(content.images), content.publishedAt,
        content.text ? 'done' : 'failed', content.warning, content.text ? Date.now() : null,
        Number(!!content.text || retryable(content.warning ?? 'empty_content')), Number(willRetry), itemId, now).run();
    return content.text ? 'done' : willRetry ? 'retry' : 'failed';
  } catch (error) {
    // Only persist controlled reason codes, never arbitrary response bodies/URLs.
    const reason = error instanceof FetchError ? error.message : error instanceof DOMException
      && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'fetch_failed';
    await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error=?,fetch_retryable=? WHERE id=? AND fetch_attempted_at=? AND fetch_status='fetching'`)
      .bind(reason.slice(0, 500), Number(retryable(reason)), itemId, now).run();
    return retryable(reason) && item.fetch_attempts < MAX_FETCH_ATTEMPTS ? 'retry' : 'failed';
  }
}

export async function recoverFetching(db: D1Database, now = Date.now(), limit = 100): Promise<void> {
  await db.prepare(`UPDATE items SET fetch_status='failed',fetch_error=CASE WHEN fetch_attempts>=3 THEN 'fetch_attempts_exhausted' ELSE 'fetch_interrupted' END,
    job_enqueued_at=NULL WHERE id IN (SELECT id FROM items WHERE fetch_status='fetching'
      AND (fetch_attempted_at IS NULL OR fetch_attempted_at<?) ORDER BY fetch_attempted_at LIMIT ?)`)
    .bind(now - FETCH_LEASE_MS, limit).run();
}
