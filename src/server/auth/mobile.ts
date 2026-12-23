import { Hono } from 'hono';
import { randomToken, secretEqual, sha256, sha256Base64Url } from '../crypto';
import type { AppEnv } from '../types';
import { failure, rateLimited, releaseAttempt, reserveAttempt } from './rate-limit';
import { createSession } from './session';

export const MOBILE_CODE_LIFETIME = 60 * 1000;
export const MOBILE_CODE_LIMIT = 100;
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export const mobileAuthRoutes = new Hono<AppEnv>();

mobileAuthRoutes.post('/code', async c => {
  if (c.get('authMethod') !== 'cookie') return c.json({ error: 'cookie_session_required' }, 403);
  const body = await c.req.json<{ code_challenge?: unknown }>();
  if (typeof body.code_challenge !== 'string' || !CODE_CHALLENGE_RE.test(body.code_challenge)) {
    return c.json({ error: 'invalid_code_challenge' }, 400);
  }
  const code = randomToken();
  const now = Date.now();
  const results = await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM mobile_auth_codes WHERE expires_at <= ?').bind(now),
    c.env.DB.prepare(`INSERT INTO mobile_auth_codes (code_hash, code_challenge, expires_at)
      SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM mobile_auth_codes) < ?`)
      .bind(await sha256(code), body.code_challenge, now + MOBILE_CODE_LIFETIME, MOBILE_CODE_LIMIT),
  ]);
  if (!results[results.length - 1].meta.changes) return rateLimited(c, MOBILE_CODE_LIFETIME);
  return c.json({ code }, 201);
});

mobileAuthRoutes.post('/exchange', async c => {
  const attempt = await reserveAttempt(c);
  if (typeof attempt !== 'string') return attempt;
  const body = await c.req.json<{ code?: unknown; code_verifier?: unknown }>();
  if (typeof body.code !== 'string' || !CODE_RE.test(body.code)
    || typeof body.code_verifier !== 'string' || !CODE_VERIFIER_RE.test(body.code_verifier)) {
    return failure(c);
  }
  // Atomic delete prevents replay even on concurrent requests.
  const row = await c.env.DB.prepare(`DELETE FROM mobile_auth_codes WHERE code_hash = ?
    RETURNING code_challenge, expires_at`)
    .bind(await sha256(body.code)).first<{ code_challenge: string; expires_at: number }>();
  if (!row || row.expires_at <= Date.now()) return failure(c);
  const computed = await sha256Base64Url(body.code_verifier);
  if (!await secretEqual(computed, row.code_challenge)) return failure(c);
  await releaseAttempt(c, attempt);
  const { token, expiresAt } = await createSession(c);
  return c.json({ token, expires_at: expiresAt });
});
