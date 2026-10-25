import type { Context } from 'hono';
import { sha256 } from '../crypto';
import type { AppEnv } from '../types';

export const FAILURE_WINDOW = 15 * 60 * 1000;
export const FAILURE_LIMIT = 10;
export const OPTIONS_WINDOW = 60 * 1000;
export const OPTIONS_LIMIT = 20;

async function ipHash(c: Context<AppEnv>) {
  // Cloudflare overwrites this header at the edge; missing local IP shares a bucket.
  return sha256(c.req.header('CF-Connecting-IP') ?? 'local');
}

export async function rateLimit(c: Context<AppEnv>): Promise<Response | null> {
  const now = Date.now();
  const result = await c.env.DB.prepare(`SELECT COUNT(*) AS count, MIN(created_at) AS oldest
    FROM auth_failures WHERE ip_hash = ? AND created_at > ?`)
    .bind(await ipHash(c), now - FAILURE_WINDOW).first<{ count: number; oldest: number | null }>();
  if (result && result.count >= FAILURE_LIMIT) {
    c.header('Retry-After', String(Math.max(1, Math.ceil(((result.oldest ?? now) + FAILURE_WINDOW - now) / 1000))));
    return c.json({ error: 'rate_limited' }, 429);
  }
  return null;
}

export function rateLimited(c: Context<AppEnv>, window: number): Response {
  c.header('Retry-After', String(Math.ceil(window / 1000)));
  return c.json({ error: 'rate_limited' }, 429);
}

// Count in-flight verification as a failure until authentication succeeds.
export async function reserveAttempt(c: Context<AppEnv>): Promise<string | Response> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const hash = await ipHash(c);
  const result = await c.env.DB.prepare(`INSERT INTO auth_failures(id, ip_hash, created_at)
    SELECT ?,?,? WHERE (SELECT COUNT(*) FROM auth_failures WHERE ip_hash = ? AND created_at > ?) < ?`)
    .bind(id, hash, now, hash, now - FAILURE_WINDOW, FAILURE_LIMIT).run();
  return result.meta.changes ? id : rateLimited(c, FAILURE_WINDOW);
}

export async function releaseAttempt(c: Context<AppEnv>, id: string): Promise<void> {
  await c.env.DB.prepare('DELETE FROM auth_failures WHERE id = ?').bind(id).run();
}

export function failure(c: Context<AppEnv>): Response {
  return c.json({ error: 'authentication_failed' }, 401);
}

export async function limitOptions(c: Context<AppEnv>): Promise<Response | null> {
  await pruneAuthData(c.env.DB);
  const now = Date.now();
  const hash = await ipHash(c);
  const result = await c.env.DB.prepare(`INSERT INTO auth_options(id, ip_hash, created_at)
    SELECT ?,?,? WHERE (SELECT COUNT(*) FROM auth_options WHERE ip_hash = ? AND created_at > ?) < ?`)
    .bind(crypto.randomUUID(), hash, now, hash, now - OPTIONS_WINDOW, OPTIONS_LIMIT).run();
  if (!result.meta.changes) return rateLimited(c, OPTIONS_WINDOW);
  return rateLimit(c);
}

export async function pruneAuthData(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM auth_failures WHERE created_at <= ?').bind(now - FAILURE_WINDOW),
    db.prepare('DELETE FROM auth_options WHERE created_at <= ?').bind(now - OPTIONS_WINDOW),
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
  ]);
}
