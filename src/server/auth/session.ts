import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { randomToken, sha256 } from '../crypto';
import type { AppEnv, Session } from '../types';

export const SESSION_COOKIE = 'linkshelf_session';
export const SESSION_LIFETIME = 400 * 24 * 60 * 60 * 1000;
export const SESSION_REFRESH = 60 * 60 * 1000;

function writeCookie(c: Context<AppEnv>, token: string) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true, secure: true, sameSite: 'Lax', path: '/',
    maxAge: SESSION_LIFETIME / 1000,
  });
}

export function clearSessionCookie(c: Context<AppEnv>) {
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
}

export async function issueSession(c: Context<AppEnv>): Promise<void> {
  const token = randomToken();
  const now = Date.now();
  await c.env.DB.prepare(`INSERT INTO sessions
    (id,token_hash,created_at,last_seen_at,expires_at,user_agent) VALUES (?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME,
      c.req.header('User-Agent')?.slice(0, 500) ?? null).run();
  writeCookie(c, token);
}

export async function readSession(c: Context<AppEnv>): Promise<Session | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  const now = Date.now();
  let session = await c.env.DB.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256(token), now).first<Session>();
  if (!session) { clearSessionCookie(c); return null; }
  if (now - session.last_seen_at >= SESSION_REFRESH) {
    // Conditional update never recreates a revoked/expired session.
    session = await c.env.DB.prepare(`UPDATE sessions SET last_seen_at = ?, expires_at = ?
      WHERE id = ? AND expires_at > ? RETURNING *`)
      .bind(now, now + SESSION_LIFETIME, session.id, now).first<Session>();
    if (!session) { clearSessionCookie(c); return null; }
    writeCookie(c, token);
  }
  return session;
}
