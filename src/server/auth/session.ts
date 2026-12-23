import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { randomToken, sha256 } from '../crypto';
import type { AppEnv, Session } from '../types';

export const SESSION_COOKIE = 'linkshelf_session';
export const SESSION_LIFETIME = 400 * 24 * 60 * 60 * 1000;
export const SESSION_REFRESH = 60 * 60 * 1000;
const BEARER_SESSION_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

function writeCookie(c: Context<AppEnv>, token: string) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true, secure: true, sameSite: 'Lax', path: '/',
    maxAge: SESSION_LIFETIME / 1000,
  });
}

export function clearSessionCookie(c: Context<AppEnv>) {
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
}

export async function createSession(c: Context<AppEnv>): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken();
  const now = Date.now();
  const expiresAt = now + SESSION_LIFETIME;
  await c.env.DB.prepare(`INSERT INTO sessions
    (id,token_hash,created_at,last_seen_at,expires_at,user_agent) VALUES (?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(), await sha256(token), now, now, expiresAt,
      c.req.header('User-Agent')?.slice(0, 500) ?? null).run();
  return { token, expiresAt };
}

export async function issueSession(c: Context<AppEnv>): Promise<void> {
  const { token } = await createSession(c);
  writeCookie(c, token);
}

async function lookupAndSlideSession(c: Context<AppEnv>, token: string): Promise<{ session: Session; slid: boolean } | null> {
  const now = Date.now();
  let session = await c.env.DB.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256(token), now).first<Session>();
  if (!session) return null;
  if (now - session.last_seen_at >= SESSION_REFRESH) {
    // Conditional update never recreates a revoked/expired session.
    session = await c.env.DB.prepare(`UPDATE sessions SET last_seen_at = ?, expires_at = ?
      WHERE id = ? AND expires_at > ? RETURNING *`)
      .bind(now, now + SESSION_LIFETIME, session.id, now).first<Session>();
    if (!session) return null;
    return { session, slid: true };
  }
  return { session, slid: false };
}

export async function readSession(c: Context<AppEnv>): Promise<Session | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  const found = await lookupAndSlideSession(c, token);
  if (!found) { clearSessionCookie(c); return null; }
  if (found.slid) writeCookie(c, token);
  return found.session;
}

export async function readBearerSession(c: Context<AppEnv>): Promise<Session | null> {
  const match = BEARER_SESSION_RE.exec(c.req.header('Authorization') ?? '');
  if (!match) return null;
  const found = await lookupAndSlideSession(c, match[1]);
  return found ? found.session : null;
}
