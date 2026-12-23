import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from './types';
import { authRoutes, passkeyRoutes, hasPasskeys } from './auth/passkeys';
import { mobileAuthRoutes } from './auth/mobile';
import { tokenRoutes, requireToken } from './auth/tokens';
import { clearSessionCookie, readBearerSession, readSession } from './auth/session';
import { saveItem, getItem } from './items';
import { aiRoutes, resummarizeRoutes } from './ai/routes';
import { consumeJobs, runScheduled } from './jobs';
import { libraryRoutes } from './library';
import { mcpHandler } from './mcp';
import type { Bindings, Job } from './types';

export const app = new Hono<AppEnv>();
const publicRoutes = new Set([
  'GET /api/auth/status', 'POST /api/auth/setup/options', 'POST /api/auth/setup/verify',
  'POST /api/auth/login/options', 'POST /api/auth/login/verify', 'POST /api/auth/mobile/exchange',
]);
const isTokenEndpoint = (path: string) => path === '/api/ingest' || path === '/mcp';
const isMobileExchange = (method: string, path: string) => method === 'POST' && path === '/api/auth/mobile/exchange';

app.use('*', async (c, next) => {
  const path = c.req.path;
  const api = path === '/api' || path.startsWith('/api/') || path === '/mcp' || path.startsWith('/mcp/');
  if (!api) return c.env.ASSETS.fetch(c.req.raw);
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  // MCP and native mobile exchange omit Origin; browsers must match the
  // configured origin before body parsing or authentication work.
  const originHeader = c.req.header('Origin');
  if ((path === '/mcp' || isMobileExchange(c.req.method, path))
    && originHeader !== undefined && originHeader !== c.env.APP_ORIGIN) {
    return c.json({ error: 'origin_forbidden' }, 403);
  }
  if (!publicRoutes.has(`${c.req.method} ${path}`) && !isTokenEndpoint(path)) {
    const hasAuthHeader = c.req.header('Authorization') !== undefined;
    if (hasAuthHeader) {
      // Bearer session requests never fall back to cookies and reject cross-origin browsers.
      if (originHeader !== undefined && originHeader !== c.env.APP_ORIGIN) {
        return c.json({ error: 'origin_forbidden' }, 403);
      }
      const session = await readBearerSession(c);
      if (!session) return c.json({ error: 'unauthorized' }, 401);
      c.set('session', session);
      c.set('authMethod', 'bearer');
    } else {
      const session = await readSession(c);
      if (!session) return c.json({ error: 'unauthorized' }, 401);
      c.set('session', session);
      c.set('authMethod', 'cookie');
    }
  }
  // Protect cookie-authenticated and public auth mutations against CSRF.
  // Bearer-authenticated native requests and token endpoints never accept cookies.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !isTokenEndpoint(path)
    && !isMobileExchange(c.req.method, path) && c.get('authMethod') !== 'bearer'
    && originHeader !== c.env.APP_ORIGIN) {
    return c.json({ error: 'origin_forbidden' }, 403);
  }
  await next();
});
app.use('*', bodyLimit({ maxSize: 64 * 1024, onError: c => c.json({ error: 'body_too_large' }, 413) }));
app.get('/api/auth/status', async c => c.json({
  setupRequired: !await hasPasskeys(c.env.DB), authenticated: !!await readSession(c),
}));
app.route('/api/auth', authRoutes);
app.route('/api/auth/mobile', mobileAuthRoutes);
app.route('/api/passkeys', passkeyRoutes);
app.route('/api/tokens', tokenRoutes);
app.route('/api/settings/ai', aiRoutes);
app.route('/api/items', resummarizeRoutes);
app.route('/api', libraryRoutes);
app.get('/api/me', c => c.json({ authenticated: true }));
app.post('/api/auth/logout', async c => {
  await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(c.get('session').id).run();
  if (c.get('authMethod') !== 'bearer') clearSessionCookie(c);
  return c.json({ ok: true });
});
app.post('/api/auth/logout-all', async c => {
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM sessions'),
    c.env.DB.prepare('DELETE FROM mobile_auth_codes'),
  ]);
  if (c.get('authMethod') !== 'bearer') clearSessionCookie(c);
  return c.json({ ok: true });
});
app.use('/api/ingest', requireToken(['ios', 'extension']));
app.post('/api/ingest', saveItem);
app.all('/api/ingest', c => c.json({ error: 'method_not_allowed' }, 405));
app.post('/api/items', saveItem);
app.get('/api/items/:id', getItem);
app.all('/mcp', requireToken(['mcp']), mcpHandler);
app.notFound(c => c.json({ error: 'not_found' }, 404));
app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: 'invalid_request' }, error.status);
  if (error instanceof SyntaxError) return c.json({ error: 'invalid_json' }, 400);
  // Never expose exceptions, credentials, request bodies or secret bindings.
  return c.json({ error: 'internal_error' }, 500);
});

export default {
  fetch: app.fetch,
  queue(batch: MessageBatch<Job>, env: Bindings) {
    return consumeJobs(batch, env);
  },
  scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(env));
  },
};
