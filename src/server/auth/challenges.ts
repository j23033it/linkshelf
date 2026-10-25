import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { randomToken, sha256 } from '../crypto';
import type { AppEnv } from '../types';
import { rateLimited } from './rate-limit';

export const CHALLENGE_COOKIE = 'linkshelf_challenge';
const CHALLENGE_LIFETIME = 5 * 60 * 1000;
export const CHALLENGE_LIMIT = 1000;
type Purpose = 'setup' | 'register' | 'login';

export async function saveChallenge(c: Context<AppEnv>, challenge: string, purpose: Purpose, sessionId: string | null = null) {
  const previous = getCookie(c, CHALLENGE_COOKIE);
  const token = randomToken();
  const now = Date.now();
  const statements = [c.env.DB.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').bind(now)];
  if (previous && previous.length <= 128) {
    statements.push(c.env.DB.prepare('DELETE FROM webauthn_challenges WHERE id_hash = ?').bind(await sha256(previous)));
  }
  statements.push(c.env.DB.prepare(`INSERT INTO webauthn_challenges
    (id_hash,challenge,purpose,session_id,expires_at) SELECT ?,?,?,?,?
    WHERE (SELECT COUNT(*) FROM webauthn_challenges) < ?`)
    .bind(await sha256(token), challenge, purpose, sessionId, now + CHALLENGE_LIFETIME, CHALLENGE_LIMIT));
  const results = await c.env.DB.batch(statements);
  if (!results[results.length - 1].meta.changes) return rateLimited(c, CHALLENGE_LIFETIME);
  setCookie(c, CHALLENGE_COOKIE, token, {
    httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: CHALLENGE_LIFETIME / 1000,
  });
  return null;
}

export async function consumeChallenge(c: Context<AppEnv>, purpose: Purpose, sessionId: string | null = null): Promise<string | null> {
  const token = getCookie(c, CHALLENGE_COOKIE);
  deleteCookie(c, CHALLENGE_COOKIE, { path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
  if (!token || token.length > 128) return null;
  // DELETE RETURNING makes consumption atomic, including simultaneous verifications.
  const row = await c.env.DB.prepare(`DELETE FROM webauthn_challenges WHERE id_hash = ?
    RETURNING challenge,purpose,session_id,expires_at`)
    .bind(await sha256(token)).first<{ challenge: string; purpose: Purpose; session_id: string | null; expires_at: number }>();
  if (!row || row.expires_at <= Date.now() || row.purpose !== purpose || row.session_id !== sessionId) return null;
  return row.challenge;
}
