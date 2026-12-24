import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { decrypt, encrypt } from '../crypto';
import { AiError, BUILTIN_PRICES, DEFAULT_MODEL, DEFAULT_PROVIDER, DEFAULT_THINKING_LEVEL, estimatedCost, isThinkingLevel, validPrice, type CallDiagnostics, type Price } from './model';
import { estimateInputTokens, gatewayCall, gatewayReady, logAiCall, requestBody, TEST_MAX_OUTPUT_TOKENS } from './gateway';
import { activeAiConfig, getSettings, modelPrice, reserveUsage, settleUsage, usageStatus } from './store';
import { enqueueJob, requeuePending } from '../jobs';
import { AI_BLOCKED_BY_DEDUPE } from '../dedupe';

export const aiRoutes = new Hono<AppEnv>();
const object = (body: unknown): body is Record<string, unknown> => !!body && typeof body === 'object' && !Array.isArray(body);
const money = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000;

aiRoutes.get('/', async c => {
  const row = (await getSettings(c.env.DB))!;
  const prices = await c.env.DB.prepare("SELECT * FROM ai_model_prices WHERE provider='google' AND model=? ORDER BY model")
    .bind(DEFAULT_MODEL).all();
  return c.json({
    ai_provider: DEFAULT_PROVIDER,
    ai_model: DEFAULT_MODEL,
    ai_thinking_level: isThinkingLevel(row.ai_thinking_level) ? row.ai_thinking_level : DEFAULT_THINKING_LEVEL,
    ai_api_key_last4: row.ai_api_key_last4,
    daily_limit: row.daily_limit,
    cost_limit_1h: row.cost_limit_1h,
    cost_limit_24h: row.cost_limit_24h,
    ai_paused: !!row.ai_paused,
    pause_reason: row.ai_pause_reason,
    builtin_prices: BUILTIN_PRICES,
    price_overrides: prices.results,
  });
});

aiRoutes.put('/', async c => {
  const body: unknown = await c.req.json();
  const allowedKeys = ['ai_thinking_level', 'daily_limit', 'cost_limit_1h', 'cost_limit_24h'];
  if (!object(body) || !Object.keys(body).length || Object.keys(body).some(key => !allowedKeys.includes(key))
    || ('ai_thinking_level' in body && !isThinkingLevel(body.ai_thinking_level))
    || ('daily_limit' in body && (!Number.isSafeInteger(body.daily_limit) || !money(body.daily_limit)))
    || ['cost_limit_1h', 'cost_limit_24h'].some(key => key in body && !money(body[key]))) {
    return c.json({ error: 'invalid_ai_settings' }, 400);
  }
  const current = (await getSettings(c.env.DB))!;
  const thinkingLevel = body.ai_thinking_level ?? (isThinkingLevel(current.ai_thinking_level) ? current.ai_thinking_level : DEFAULT_THINKING_LEVEL);
  const result = await c.env.DB.prepare(`UPDATE settings SET ai_provider=?,ai_model=?,ai_thinking_level=?,
    daily_limit=?,cost_limit_1h=?,cost_limit_24h=?,ai_config_version=ai_config_version+1
    WHERE id=1 AND ai_config_version=?`)
    .bind(DEFAULT_PROVIDER, DEFAULT_MODEL, thinkingLevel,
      body.daily_limit ?? current.daily_limit,
      body.cost_limit_1h ?? current.cost_limit_1h,
      body.cost_limit_24h ?? current.cost_limit_24h,
      current.ai_config_version).run();
  return result.meta.changes ? c.json({ ok: true }) : c.json({ error: 'settings_changed' }, 409);
});

aiRoutes.put('/key', async c => {
  const body: unknown = await c.req.json();
  if (!object(body) || Object.keys(body).join(',') !== 'key' || typeof body.key !== 'string' || !/^[\x21-\x7e]{8,4096}$/.test(body.key)) {
    return c.json({ error: 'invalid_api_key' }, 400);
  }
  const current = (await getSettings(c.env.DB))!;
  const ciphertext = await encrypt(body.key, c.env.ENCRYPTION_KEY);
  const result = await c.env.DB.prepare(`UPDATE settings SET ai_provider=?,ai_model=?,ai_api_key_encrypted=?,ai_api_key_last4=?,
    ai_config_version=ai_config_version+1 WHERE id=1 AND ai_config_version=?`)
    .bind(DEFAULT_PROVIDER, DEFAULT_MODEL, ciphertext, body.key.slice(-4), current.ai_config_version).run();
  return result.meta.changes ? c.json({ ok: true, last4: body.key.slice(-4) }) : c.json({ error: 'settings_changed' }, 409);
});

aiRoutes.delete('/key', async c => {
  await c.env.DB.prepare(`UPDATE settings SET ai_api_key_encrypted=NULL,ai_api_key_last4=NULL,ai_config_version=ai_config_version+1 WHERE id=1`).run();
  return c.json({ ok: true });
});

aiRoutes.put('/prices', async c => {
  const body: unknown = await c.req.json();
  if (!object(body)) return c.json({ error: 'invalid_model_price' }, 400);
  const keys = Object.keys(body).sort().join(',');
  const validKeys = keys === 'cache_write_per_mtok,cached_input_per_mtok,input_per_mtok,output_per_mtok'
    || keys === 'cache_write_per_mtok,cached_input_per_mtok,input_per_mtok,model,output_per_mtok,provider';
  if (!validKeys
    || ('provider' in body && body.provider !== DEFAULT_PROVIDER)
    || ('model' in body && body.model !== DEFAULT_MODEL)
    || !validPrice(body)) {
    return c.json({ error: 'invalid_model_price' }, 400);
  }
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO ai_model_prices(provider,model,input_per_mtok,cached_input_per_mtok,cache_write_per_mtok,output_per_mtok) VALUES(?,?,?,?,?,?)
      ON CONFLICT(provider,model) DO UPDATE SET input_per_mtok=excluded.input_per_mtok,
      cached_input_per_mtok=excluded.cached_input_per_mtok,cache_write_per_mtok=excluded.cache_write_per_mtok,output_per_mtok=excluded.output_per_mtok`)
      .bind(DEFAULT_PROVIDER, DEFAULT_MODEL, body.input_per_mtok, body.cached_input_per_mtok, body.cache_write_per_mtok, body.output_per_mtok),
    c.env.DB.prepare(`UPDATE settings SET ai_config_version=ai_config_version+1 WHERE id=1`),
  ]);
  return c.json({ ok: true });
});

aiRoutes.get('/usage', async c => c.json(await usageStatus(c.env.DB)));

aiRoutes.post('/migration/requeue', async c => {
  const body: unknown = await c.req.json();
  if (!object(body) || Object.keys(body).join(',') !== 'limit' || typeof body.limit !== 'number'
    || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 25) return c.json({ error: 'invalid_requeue_limit' }, 400);
  const now = Date.now();
  const admitted = await c.env.DB.prepare(`UPDATE settings SET migration_requeued_at=? WHERE id=1
    AND (migration_requeued_at IS NULL OR migration_requeued_at<=?)`).bind(now, now - 60_000).run();
  if (!admitted.meta.changes) {
    c.header('Retry-After', '60');
    return c.json({ error: 'rate_limited' }, 429);
  }
  // Session + exact Origin are enforced by the app middleware. Unlike /resume,
  // this endpoint never clears a pause or resets any attempt/usage counter.
  const enqueued = await requeuePending(c.env, body.limit, now, 'karakeep');
  return c.json({ ok: true, enqueued, limit: body.limit, retry_after_seconds: 60 }, 202);
});

aiRoutes.post('/resume', async c => {
  await c.env.DB.prepare(`UPDATE settings SET ai_paused=0,ai_pause_reason=NULL,ai_429_streak=0,ai_config_version=ai_config_version+1 WHERE id=1`).run();
  c.executionCtx.waitUntil(requeuePending(c.env));
  return c.json({ ok: true, ...await usageStatus(c.env.DB) });
});

aiRoutes.post('/test', async c => {
  const started = Date.now();
  const failed = (code: string, status: 400 | 409 | 502, diagnostics: CallDiagnostics = { http_status: null, duration_ms: Math.max(0, Date.now() - started) }, unknownUsagePaths: string[] = []) =>
    c.json({ ok: false, error: code, reason: code, ...diagnostics, unknown_usage_paths: unknownUsagePaths }, status);
  const settings = (await getSettings(c.env.DB))!;
  const config = activeAiConfig(settings);
  if (!config || !gatewayReady(c.env)) return failed('ai_not_configured', 409);
  const { model, encryptedKey } = config;
  const price: Price | null = await modelPrice(c.env.DB, model);
  if (!price) return failed('unknown_model_price', 409);
  let key: string;
  try { key = await decrypt(encryptedKey, c.env.ENCRYPTION_KEY); }
  catch { return failed('api_key_unavailable', 409); }
  // Connection tests always use low effort to stay fast and inexpensive.
  const body = requestBody([{ role: 'user', content: '接続確認です。JSONで {"ok":true} だけ返してください。' }], TEST_MAX_OUTPUT_TOKENS, 'low', true);
  const input = estimateInputTokens(body), id = crypto.randomUUID();
  if (!await reserveUsage(c.env.DB, {
    id, operationId: id, itemId: null, model, input, output: TEST_MAX_OUTPUT_TOKENS,
    cost: estimatedCost(input, TEST_MAX_OUTPUT_TOKENS, price),
    version: settings.ai_config_version, purpose: 'test',
  })) return failed('ai_admission_deferred', 409);
  let result;
  try { result = await gatewayCall(c.env, model, key, body, price, undefined, 'test'); }
  catch (error) {
    const code = error instanceof AiError ? error.message : 'ai_failed';
    const paths = error instanceof AiError ? error.unknownUsagePaths : [];
    const diagnostics = error instanceof AiError && error.diagnostics ? error.diagnostics : { http_status: null, duration_ms: Math.max(0, Date.now() - started) };
    logAiCall(model, diagnostics, code);
    await settleUsage(c.env.DB, id, null, price, code, true, paths);
    return failed(code, 502, diagnostics, paths);
  }
  let ok = false;
  try { ok = result.complete && typeof result.content === 'string' && JSON.parse(result.content).ok === true; } catch { /* Invalid test output. */ }
  const stopped = await settleUsage(c.env.DB, id, result.usage, price, ok ? null : 'invalid_ai_output');
  const reason = stopped ?? (ok ? 'ok' : 'invalid_ai_output');
  logAiCall(model, result.diagnostics, reason);
  if (stopped || !ok) return failed(reason, 502, result.diagnostics);
  return c.json({ ok: true, reason, ...result.diagnostics, unknown_usage_paths: [] });
});

export const resummarizeRoutes = new Hono<AppEnv>();
export async function requestResummary(env: AppEnv['Bindings'], id: string) {
  const row = await env.DB.prepare(`SELECT status,error,quote_judged,quote_target_id,${AI_BLOCKED_BY_DEDUPE('items')} AS blocked FROM items WHERE id=?`)
    .bind(id).first<{ status: string; error: string | null; blocked: number; quote_judged: number; quote_target_id: string | null }>();
  if (!row) return { error: 'not_found' } as const;
  if (row.quote_judged && !row.quote_target_id && row.status === 'done') return { error: 'resummary_unavailable' } as const;
  if (row.quote_judged && !row.quote_target_id && row.status !== 'done') return { error: 'addendum_failed' } as const;
  if (row.error === 'quote_cycle') return { error: 'quote_cycle' } as const;
  if (row.status === 'processing') return { error: 'ai_busy' } as const;
  if (row.status === 'pending') return { ok: true, status: 'pending' } as const;
  const result = await env.DB.prepare(`UPDATE items SET status='pending',retry_count=0,error=NULL,ai_claim_id=NULL,ai_started_at=NULL,ai_retryable=1,
    ai_runs=MAX(ai_runs,1),ai_call_count=0,job_enqueued_at=NULL WHERE id=? AND status NOT IN ('processing','pending')
    AND NOT (quote_judged=1 AND quote_target_id IS NULL)
    AND COALESCE(error,'')!='quote_cycle' AND NOT (status='failed' AND ai_retryable=1 AND retry_count>0 AND retry_count<3)`)
    .bind(id).run();
  if (!result.meta.changes) {
    const current = await env.DB.prepare('SELECT status,error,quote_judged,quote_target_id FROM items WHERE id=?').bind(id).first<{ status: string; error: string | null; quote_judged: number; quote_target_id: string | null }>();
    if (current?.error === 'quote_cycle') return { error: 'quote_cycle' } as const;
    if (current?.quote_judged && !current.quote_target_id) return { error: current.status === 'done' ? 'resummary_unavailable' : 'addendum_failed' } as const;
    return current?.status === 'processing' ? { error: 'ai_busy' } as const : { ok: true, status: 'pending' } as const;
  }
  // A duplicate or keyless member stays pending but is not enqueued. Cron
  // picks it up after the merge, or after filling dedupe_key.
  if (!row.blocked) await enqueueJob(env, { type: 'ai', itemId: id });
  return { ok: true, status: 'pending' } as const;
}

resummarizeRoutes.post('/:id/resummarize', async c => {
  const result = await requestResummary(c.env, c.req.param('id'));
  return c.json(result, 'error' in result ? result.error === 'not_found' ? 404 : 409 : 202);
});
