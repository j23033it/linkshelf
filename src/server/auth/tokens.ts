import { createMiddleware } from 'hono/factory';
import { randomToken, sha256 } from '../crypto';
import type { AppEnv, TokenPurpose } from '../types';
import { Hono } from 'hono';

export function requireToken(purposes: readonly TokenPurpose[]) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(c.req.header('Authorization') ?? '');
    if (!match) return c.json({ error: 'unauthorized' }, 401);
    const row = await c.env.DB.prepare('SELECT id,purpose FROM api_tokens WHERE token_hash = ?')
      .bind(await sha256(match[1])).first<{ id: string; purpose: TokenPurpose }>();
    if (!row) return c.json({ error: 'unauthorized' }, 401);
    if (!purposes.includes(row.purpose)) return c.json({ error: 'token_scope_forbidden' }, 403);
    c.set('tokenPurpose', row.purpose);
    await c.env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(Date.now(), row.id).run();
    await next();
  });
}

export const tokenRoutes = new Hono<AppEnv>();
tokenRoutes.get('/', async c => {
  const rows = await c.env.DB.prepare('SELECT id,name,purpose,created_at,last_used_at FROM api_tokens ORDER BY purpose').all();
  return c.json(rows.results);
});
tokenRoutes.post('/:purpose', async c => {
  const purpose = c.req.param('purpose');
  if (!['ios', 'extension', 'mcp'].includes(purpose)) return c.json({ error: 'invalid_purpose' }, 400);
  const token = randomToken();
  await c.env.DB.prepare(`INSERT INTO api_tokens(id,name,purpose,token_hash,created_at)
    VALUES(?,?,?,?,?) ON CONFLICT(purpose) DO UPDATE SET
    id=excluded.id,token_hash=excluded.token_hash,created_at=excluded.created_at,last_used_at=NULL`)
    .bind(crypto.randomUUID(), purpose, purpose, await sha256(token), Date.now()).run();
  return c.json({ purpose, token }, 201);
});
