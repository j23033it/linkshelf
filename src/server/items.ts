import type { Context } from 'hono';
import type { AppEnv } from './types';
import { dedupeKey, extractFirstUrl, isXHost, normalizeUrl } from '../shared/url';
import { findDuplicate, redirectTarget } from './dedupe';
import { enqueueJob } from './jobs';
import { detail } from './library';

export async function saveItem(c: Context<AppEnv>) {
  const body: unknown = await c.req.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ ok: false, error: 'invalid_input' }, 400);
  const input = body as Record<string, unknown>;
  const value = typeof input.url === 'string' && input.url.trim() ? input.url : input.text;
  if (typeof value !== 'string') return c.json({ ok: false, error: 'invalid_url' }, 400);
  let normalized: ReturnType<typeof normalizeUrl>;
  let original: string;
  try {
    // A dedicated URL field keeps meaningful trailing punctuation/query values.
    // Text shares may have prose delimiters, which extractFirstUrl trims.
    original = value === input.url && /^https?:\/\/\S+$/i.test(value.trim())
      ? value.trim() : extractFirstUrl(value) ?? value.trim();
    normalized = normalizeUrl(original);
  } catch { return c.json({ ok: false, error: 'invalid_url' }, 400); }
  const source = c.req.path === '/api/ingest' ? c.get('tokenPurpose') === 'ios' ? 'share' : 'extension' : 'web';
  const key = dedupeKey(normalized.canonicalUrl);
  const id = crypto.randomUUID();
  const unsupportedX = normalized.kind === 'web' && isXHost(new URL(normalized.canonicalUrl).hostname);
  const postId = normalized.postId;
  // One transaction: the uniqueness checks and the insert cannot be split by a
  // concurrent save of another URL variant with the same dedupe_key.
  const results = await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,fetch_status,fetch_error,dedupe_key)
      SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM items WHERE dedupe_key=?)
      AND NOT EXISTS(SELECT 1 FROM item_refs WHERE ref_key=?)
      AND NOT EXISTS(SELECT 1 FROM item_keys WHERE dedupe_key=?)
      ${postId ? 'AND NOT EXISTS(SELECT 1 FROM item_posts WHERE post_id=?)' : ''}
      ON CONFLICT(canonical_url) DO NOTHING RETURNING id`)
      .bind(id, original, normalized.canonicalUrl, normalized.kind, source, Date.now(),
        unsupportedX ? 'failed' : 'pending', unsupportedX ? 'unsupported_x_url' : null, key, key, key, key,
        ...(postId ? [postId] : [])),
    c.env.DB.prepare(`INSERT OR IGNORE INTO item_keys(dedupe_key,item_id)
      SELECT ?,id FROM items WHERE id IN (SELECT item_id FROM item_refs WHERE ref_key=?)
        AND NOT EXISTS(SELECT 1 FROM items WHERE id=? OR dedupe_key=? OR canonical_url=?)
        AND NOT EXISTS(SELECT 1 FROM item_posts WHERE post_id=?)
      ORDER BY (status='done') DESC,created_at,id LIMIT 1`).bind(key, key, id, key, normalized.canonicalUrl, postId),
    ...(postId ? [c.env.DB.prepare(`INSERT OR IGNORE INTO item_posts(post_id,item_id)
      SELECT ?,? WHERE EXISTS(SELECT 1 FROM items WHERE id=?)`).bind(postId, id, id)] : []),
  ]);
  const inserted = (results[0].results[0] as { id?: string } | undefined)?.id;
  const itemId = inserted ?? await findDuplicate(c.env.DB, normalized.canonicalUrl, key, postId);
  if (!itemId) throw new Error('item_missing');
  if (inserted && !unsupportedX) c.executionCtx.waitUntil(enqueueJob(c.env, { type: 'fetch', itemId }));
  return c.json({ ok: true, id: itemId, duplicate: !inserted, canonical_url: normalized.canonicalUrl }, inserted ? 201 : 200);
}

export async function getItem(c: Context<AppEnv>) {
  const id = c.req.param('id')!;
  const item = await detail(c.env.DB, id);
  if (!item) {
    const mergedInto = await redirectTarget(c.env.DB, id);
    return mergedInto ? c.json({ error: 'not_found', merged_into: mergedInto }, 404) : c.json({ error: 'not_found' }, 404);
  }
  return c.json(item);
}
