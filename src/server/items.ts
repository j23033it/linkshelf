import type { Context } from 'hono';
import type { AppEnv } from './types';
import { extractFirstUrl, isXHost, normalizeUrl } from '../shared/url';
import { enqueueJob } from './jobs';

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
  const id = crypto.randomUUID();
  const unsupportedX = normalized.kind === 'web' && isXHost(new URL(normalized.canonicalUrl).hostname);
  const inserted = await c.env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,fetch_status,fetch_error)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(canonical_url) DO NOTHING RETURNING id`)
    .bind(id, original, normalized.canonicalUrl, normalized.kind, source, Date.now(),
      unsupportedX ? 'failed' : 'pending', unsupportedX ? 'unsupported_x_url' : null).first<{ id: string }>();
  const item = inserted ?? await c.env.DB.prepare('SELECT id FROM items WHERE canonical_url=?')
    .bind(normalized.canonicalUrl).first<{ id: string }>();
  if (!item) throw new Error('item_missing');
  if (inserted && !unsupportedX) c.executionCtx.waitUntil(enqueueJob(c.env, { type: 'fetch', itemId: item.id }));
  return c.json({ ok: true, id: item.id, duplicate: !inserted, canonical_url: normalized.canonicalUrl }, inserted ? 201 : 200);
}

export async function getItem(c: Context<AppEnv>) {
  const item = await c.env.DB.prepare('SELECT * FROM items WHERE id=?').bind(c.req.param('id')).first();
  if (!item) return c.json({ error: 'not_found' }, 404);
  return c.json({ ...item, thread_partial: !!item.thread_partial,
    thread_post_ids: JSON.parse(String(item.thread_post_ids)), image_urls: JSON.parse(String(item.image_urls)),
    quoted_content: item.quoted_content ? JSON.parse(String(item.quoted_content)) : [] });
}
