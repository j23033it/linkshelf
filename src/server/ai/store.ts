import { BUILTIN_PRICES, GOOGLE_FREE_TIER_LIMITS, GOOGLE_FREE_TIER_PRICE, japanDayStart, pacificDayStart, safeUsagePaths, tokenCost, validPrice, type Price, type Provider, type Tokens } from './model';
import { AI_BLOCKED_BY_DEDUPE } from '../dedupe';

export const MAX_AI_CALLS_PER_ITEM = 4;
export const MIGRATION_EXEMPT_BUDGET_USD = 1;

export type Settings = {
  ai_provider: Provider | null; ai_model: string | null; ai_api_key_encrypted: string | null; ai_api_key_last4: string | null;
  daily_limit: number; cost_limit_1h: number; cost_limit_24h: number; ai_paused: number; ai_pause_reason: string | null;
  ai_config_version: number; ai_429_streak: number;
  ai_fallback_provider: Provider | null; ai_fallback_model: string | null;
  ai_fallback_api_key_encrypted: string | null; ai_fallback_api_key_last4: string | null;
  ai_primary_cooldown_until: number; migration_exempt_reserved_cost: number; tag_suggested_at: number;
};
export type ServiceSlot = 'primary' | 'fallback';
export function serviceConfig(settings: Settings, slot: ServiceSlot) {
  return slot === 'primary'
    ? { provider: settings.ai_provider, model: settings.ai_model, encryptedKey: settings.ai_api_key_encrypted }
    : { provider: settings.ai_fallback_provider, model: settings.ai_fallback_model, encryptedKey: settings.ai_fallback_api_key_encrypted };
}
export const getSettings = (db: D1Database) => db.prepare('SELECT * FROM settings WHERE id=1').first<Settings>();
export async function modelPrice(db: D1Database, provider: Provider, model: string): Promise<Price | null> {
  const override = await db.prepare(`SELECT input_per_mtok,cached_input_per_mtok,cache_write_per_mtok,output_per_mtok FROM ai_model_prices
    WHERE provider=? AND model=?`).bind(provider, model).first<Price>();
  // A stored override always wins and must pass the ordinary paid-price rules.
  if (override) return validPrice(override) ? override : null;
  if (provider === 'google') return GOOGLE_FREE_TIER_PRICE;
  const price = Object.hasOwn(BUILTIN_PRICES[provider], model) ? BUILTIN_PRICES[provider][model] : null;
  return validPrice(price) ? price : null;
}
export type Reservation = {
  id: string; operationId: string; itemId: string | null; provider: Provider; model: string;
  input: number; output: number; cost: number; version: number; purpose: 'summary' | 'test' | 'tag_suggest'; continuation?: boolean;
  slot?: ServiceSlot;
  accounting?: 'google_free_tier'; targetId?: string | null; requirePrimaryCooldown?: boolean;
};
// Each statement is conditional, and batch executes in one SQLite transaction.
// No read-then-write budget decisions in JS; concurrent admissions serialize in D1.
const candidate = `WITH candidate AS (
  SELECT s.*, CASE WHEN ?12='summary'
    AND migration_exempt_reserved_cost+?8<=${MIGRATION_EXEMPT_BUDGET_USD} AND (
    (?13=0 AND ?16 IS NULL AND EXISTS(SELECT 1 FROM items WHERE id=?2 AND source='karakeep' AND ai_runs=0)) OR
    (?13=1 AND EXISTS(SELECT 1 FROM ai_usage WHERE operation_id=?3 AND exempt_limits=1))
  ) THEN 1 ELSE 0 END AS exempt
  FROM settings s WHERE id=1 AND ai_config_version=?11 AND (
    ?12 IN ('test','tag_suggest') OR EXISTS(SELECT 1 FROM items i WHERE i.id=?2 AND fetch_status='done' AND length(trim(content_text))>0
      AND NOT ${AI_BLOCKED_BY_DEDUPE('i')}
      AND ((?16 IS NULL AND i.quote_pending=0 AND i.quote_judged=0) OR (?16 IS NOT NULL AND i.quote_pending=1))
      AND ((?13=0 AND i.quote_target_id IS ?16) OR (?13=1 AND ((?16 IS NULL AND i.quote_target_id IS NULL) OR (?16 IS NOT NULL AND i.quote_target_id IS NOT NULL))))
      AND ((?13=0 AND status IN ('pending','failed') AND ai_retryable=1 AND retry_count<3 AND ai_claim_id IS NULL)
        OR (?13=1 AND status='processing' AND ai_claim_id=?3)))
  )
), budget AS (
  SELECT COALESCE(SUM(CASE WHEN created_at>?9-3600000 OR state='reserved' THEN estimated_cost ELSE 0 END),0) AS hour,
    COALESCE(SUM(estimated_cost),0) AS day FROM ai_usage WHERE created_at>?9-86400000 OR state='reserved'
), daily AS (
  SELECT COUNT(DISTINCT operation_id) AS n FROM ai_usage
  WHERE created_at>=?10 AND purpose='summary' AND exempt_limits=0
)`;
// Count active reservations even when a rolling window passes during a request.
const costsFit = `(?15=1 OR (candidate.cost_limit_1h>0 AND candidate.cost_limit_24h>0
  AND budget.hour+?8<=candidate.cost_limit_1h AND budget.day+?8<=candidate.cost_limit_24h))`;
// Successful admissions (including uncertain/failed calls) are the test slots.
// This predicate runs inside the same INSERT as the budget reservation.
const testsFit = `(?12!='test' OR (daily_limit>0
  AND (SELECT COUNT(*) FROM ai_usage WHERE purpose='test' AND created_at>?9-60000)<3
  AND (SELECT COUNT(*) FROM ai_usage WHERE purpose='test' AND created_at>?9-3600000)<20))`;
// An operation that first used an exemption must acquire a daily slot before
// its first ordinary call; an already counted operation keeps that slot.
const dailyFits = `(candidate.exempt=1 OR ?12<>'summary' OR daily.n<daily_limit
  OR EXISTS(SELECT 1 FROM ai_usage WHERE operation_id=?3 AND exempt_limits=0))`;
const slotFits = `(?12='test' OR ?13=1 OR ?14!='primary' OR ai_primary_cooldown_until<=?9
  OR ai_fallback_provider IS NULL OR ai_fallback_model IS NULL OR ai_fallback_api_key_encrypted IS NULL)`;
type PrimaryLimitReason = 'primary_cooldown' | 'primary_rate' | 'primary_daily';
type AdmissionResult = 'reserved' | 'primary_cooldown' | 'item_call_limit' | 'deferred' | { reason: PrimaryLimitReason; retryAt: number };
const freeSlotFits = `(?17=0 OR ?12='test' OR ((SELECT COUNT(*) FROM ai_usage WHERE provider='google' AND model=?5 AND created_at>?9-60000)<?18 AND (SELECT COUNT(*) FROM ai_usage WHERE provider='google' AND model=?5 AND created_at>=?20)<?19 AND (ai_primary_cooldown_until<=?9 OR (?17=1 AND (ai_fallback_provider IS NULL OR ai_fallback_model IS NULL OR ai_fallback_api_key_encrypted IS NULL)))))`;
export async function reserveUsageResult(db: D1Database, r: Reservation, now = Date.now()): Promise<AdmissionResult> {
  const freeTier = r.provider === 'google' && r.accounting === 'google_free_tier' && r.cost === 0;
  if (!Number.isFinite(r.cost) || (r.cost <= 0 && !freeTier)) return 'deferred';
  const limits = freeTier && (r.slot ?? 'primary') === 'primary' && Object.hasOwn(GOOGLE_FREE_TIER_LIMITS, r.model) ? GOOGLE_FREE_TIER_LIMITS[r.model] : null;
  const args = [r.id, r.itemId, r.operationId, r.provider, r.model, r.input, r.output, r.cost,
    now, japanDayStart(now), r.version, r.purpose, Number(!!r.continuation), r.slot ?? 'primary', Number(freeTier), r.targetId ?? null, limits ? (r.requirePrimaryCooldown ? 2 : 1) : 0, limits?.rpm ?? 0, limits?.rpd ?? 0, pacificDayStart(now)];
  const inserted = db.prepare(`${candidate} INSERT INTO ai_usage
    (id,item_id,operation_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose,state,exempt_limits,service_slot)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?12,'reserved',candidate.exempt,?14 FROM candidate,budget,daily
    WHERE (ai_paused=0 OR (candidate.exempt=1 AND COALESCE(ai_pause_reason,'cost_limit')='cost_limit'))
      AND (candidate.exempt=1 OR (${costsFit}))
      AND ${testsFit}
      AND (?12 IN ('test','tag_suggest') OR EXISTS(SELECT 1 FROM items WHERE id=?2 AND ai_call_count<${MAX_AI_CALLS_PER_ITEM}))
      AND ${slotFits}
      AND ${freeSlotFits}
      AND (?12='test' OR (SELECT COUNT(*) FROM ai_usage WHERE operation_id=?3)<3)
      AND ${dailyFits}`);
  const results = await db.batch<{ reason: string; oldest: number | null; cooldown: number | null }>([
    inserted.bind(...args),
    db.prepare(`UPDATE items SET status='processing',ai_claim_id=?,ai_started_at=?,ai_runs=ai_runs+1,error=NULL,quote_judged=MAX(quote_judged,?)
      WHERE id=? AND NOT ${AI_BLOCKED_BY_DEDUPE('items')} AND EXISTS(SELECT 1 FROM ai_usage WHERE id=?) AND ?=0`)
      .bind(r.operationId, now, Number(r.targetId != null), r.itemId, r.id, Number(!!r.continuation)),
    db.prepare(`UPDATE items SET ai_call_count=ai_call_count+1 WHERE id=? AND EXISTS(SELECT 1 FROM ai_usage WHERE id=?)`)
      .bind(r.itemId, r.id),
    // Never refund this lifetime migration budget on settlement or day changes.
    db.prepare(`UPDATE settings SET migration_exempt_reserved_cost=migration_exempt_reserved_cost+?
      WHERE id=1 AND EXISTS(SELECT 1 FROM ai_usage WHERE id=? AND exempt_limits=1)`).bind(r.cost, r.id),
    db.prepare(`${candidate} UPDATE settings SET ai_paused=1,ai_pause_reason='cost_limit'
      WHERE id=1 AND NOT EXISTS(SELECT 1 FROM ai_usage WHERE id=?1)
      AND EXISTS(SELECT 1 FROM candidate,budget,daily WHERE candidate.exempt=0 AND ai_paused=0
        AND ${slotFits} AND ${freeSlotFits} AND ${dailyFits} AND NOT (${costsFit}))`).bind(...args),
    db.prepare(`SELECT CASE WHEN COALESCE((SELECT ai_call_count FROM items WHERE id=?2),0)>=${MAX_AI_CALLS_PER_ITEM} THEN 'item_call_limit'
      WHEN ?17>0 AND ?12!='test' AND (SELECT ai_primary_cooldown_until FROM settings WHERE id=1)>?9 AND (?17=2 OR (SELECT ai_fallback_provider IS NOT NULL AND ai_fallback_model IS NOT NULL AND ai_fallback_api_key_encrypted IS NOT NULL FROM settings WHERE id=1)) THEN 'primary_cooldown'
      WHEN ?17>0 AND ?12!='test' AND (SELECT COUNT(*) FROM ai_usage WHERE provider='google' AND model=?5 AND created_at>=?20)>=?19 THEN 'primary_daily'
      WHEN ?17>0 AND ?12!='test' AND (SELECT COUNT(*) FROM ai_usage WHERE provider='google' AND model=?5 AND created_at>?9-60000)>=?18 THEN 'primary_rate'
      WHEN ?13=0 AND ?14='primary' AND (SELECT ai_primary_cooldown_until FROM settings WHERE id=1)>?9 THEN 'primary_cooldown'
      ELSE 'deferred' END AS reason,
      (SELECT MIN(created_at) FROM ai_usage WHERE provider='google' AND model=?5 AND created_at>?9-60000) AS oldest,
      (SELECT ai_primary_cooldown_until FROM settings WHERE id=1) AS cooldown`).bind(...args),
  ]);
  if (results[0].meta.changes > 0) return 'reserved';
  const result = results.at(-1)?.results[0];
  if (limits && (result?.reason === 'primary_cooldown' || result?.reason === 'primary_rate' || result?.reason === 'primary_daily')) {
    const retryAt = result.reason === 'primary_cooldown' ? result.cooldown ?? now + 60000
      : result.reason === 'primary_daily' ? pacificDayStart(pacificDayStart(now) + 36 * 60 * 60 * 1000)
        : (result.oldest ?? now) + 61000;
    return { reason: result.reason, retryAt };
  }
  return result?.reason === 'primary_cooldown' || result?.reason === 'item_call_limit' ? result.reason : 'deferred';
}
export async function reserveUsage(db: D1Database, r: Reservation, now = Date.now()): Promise<boolean> {
  return await reserveUsageResult(db, r, now) === 'reserved';
}

export async function settleUsage(db: D1Database, id: string, usage: Tokens | null, price: Price, error: string | null = null, trackOutcome = true, unknownUsagePaths: string[] = []) {
  const cost = usage ? tokenCost(usage, price) : null;
  const results = await db.batch<{ error: string | null }>([
    db.prepare(`UPDATE ai_usage SET input_tokens=COALESCE(?,input_tokens),output_tokens=COALESCE(?,output_tokens),
      cached_input_tokens=?,cache_write_tokens=?,unknown_tokens=0,
      unknown_usage_paths=CASE WHEN ?5='usage_unrecognized' THEN ?9 ELSE unknown_usage_paths END,
      estimated_cost=CASE WHEN ?5='usage_unrecognized' OR ?6>estimated_cost THEN estimated_cost ELSE COALESCE(?6,estimated_cost) END,
      state=CASE WHEN ?5='usage_unrecognized' OR ?6>estimated_cost THEN 'uncertain' ELSE ?7 END,
      error=CASE WHEN ?5='usage_unrecognized' OR ?6>estimated_cost THEN 'usage_unrecognized' ELSE ?5 END
      WHERE id=?8 AND state IN ('reserved','uncertain') AND COALESCE(error,'')!='usage_unrecognized' RETURNING error`)
      .bind(usage?.input ?? null, usage?.output ?? null, usage?.cached ?? 0, usage?.cacheWrite ?? 0,
        error, cost, usage ? 'settled' : 'uncertain', id, JSON.stringify(safeUsagePaths(unknownUsagePaths))),
    db.prepare(`UPDATE settings SET ai_429_streak=CASE WHEN ai_pause_reason IN ('gateway_429','usage_unrecognized') THEN ai_429_streak
      WHEN ?='gateway_429' THEN ai_429_streak+1 ELSE 0 END WHERE id=1 AND ?=1`)
      .bind(error, Number(trackOutcome)),
    db.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason=CASE
      WHEN ai_pause_reason='usage_unrecognized' OR EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND error='usage_unrecognized') THEN 'usage_unrecognized'
      WHEN ai_pause_reason='gateway_429' OR ai_429_streak>=2 THEN 'gateway_429'
      WHEN ai_pause_reason='ai_payment_required' OR EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND provider='engy'
        AND service_slot='fallback' AND error='ai_http_402') THEN 'ai_payment_required' ELSE 'cost_limit' END
      WHERE id=1 AND (EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND error='usage_unrecognized') OR ai_429_streak>=2
      OR EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND provider='engy' AND service_slot='fallback' AND error='ai_http_402')
      OR (EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND exempt_limits=0) AND (
        (SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE created_at>?2 OR state='reserved')>cost_limit_1h OR
        (SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE created_at>?3 OR state='reserved')>cost_limit_24h)))`)
      .bind(id, Date.now() - 3600000, Date.now() - 86400000),
  ]);
  return results[0].results[0]?.error === 'usage_unrecognized' ? 'usage_unrecognized' : null;
}

export async function usageStatus(db: D1Database, now = Date.now()) {
  const [hour, day, today, settings, unknownUsage, failed, googleRate] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens),0) AS input_tokens,COALESCE(SUM(cached_input_tokens),0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,COALESCE(SUM(unknown_tokens),0) AS unknown_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens,COALESCE(SUM(estimated_cost),0) AS estimated_cost,
      COUNT(DISTINCT CASE WHEN service_slot='fallback' AND purpose='summary' THEN operation_id END) AS fallback_operations,
      COALESCE(SUM(state='reserved'),0) AS reservations FROM ai_usage WHERE created_at>? OR state='reserved'`).bind(now - 3600000).first(),
    db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens),0) AS input_tokens,COALESCE(SUM(cached_input_tokens),0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,COALESCE(SUM(unknown_tokens),0) AS unknown_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens,COALESCE(SUM(estimated_cost),0) AS estimated_cost,
      COUNT(DISTINCT CASE WHEN service_slot='fallback' AND purpose='summary' THEN operation_id END) AS fallback_operations,
      COALESCE(SUM(state='reserved'),0) AS reservations FROM ai_usage WHERE created_at>? OR state='reserved'`).bind(now - 86400000).first(),
    db.prepare(`SELECT COUNT(DISTINCT operation_id) AS processed,COUNT(DISTINCT CASE WHEN exempt_limits=0 THEN operation_id END) AS limited
      FROM ai_usage WHERE created_at>=? AND purpose='summary'`).bind(japanDayStart(now)).first<{ processed: number; limited: number }>(),
    getSettings(db),
    db.prepare(`SELECT unknown_usage_paths FROM ai_usage WHERE error='usage_unrecognized'
      ORDER BY created_at DESC,rowid DESC LIMIT 1`).first<{ unknown_usage_paths: string | null }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM items WHERE status='failed' OR fetch_status='failed'`).first<{ n: number }>(),
    db.prepare(`WITH models AS (
      SELECT ai_model AS model FROM settings WHERE id=1 AND ai_provider='google' AND ai_model IS NOT NULL
      UNION SELECT ai_fallback_model FROM settings WHERE id=1 AND ai_fallback_provider='google' AND ai_fallback_model IS NOT NULL
    ) SELECT models.model, COALESCE(SUM(u.created_at>?1),0) AS minute_requests,
      COALESCE(SUM(CASE WHEN u.created_at>?1 THEN u.input_tokens ELSE 0 END),0) AS minute_input_tokens,
      COALESCE(SUM(u.created_at>=?2),0) AS day_requests
      FROM models LEFT JOIN ai_usage u ON u.provider='google' AND u.model=models.model
      AND (u.created_at>?1 OR u.created_at>=?2) GROUP BY models.model`)
      .bind(now - 60000, pacificDayStart(now)).all<{ model: string; minute_requests: number; minute_input_tokens: number; day_requests: number }>(),
  ]);
  const models = [...new Set([settings?.ai_provider === 'google' ? settings.ai_model : null,
    settings?.ai_fallback_provider === 'google' ? settings.ai_fallback_model : null].filter((model): model is string => model != null))];
  const google_rate = models.map(model => ({ model, minute_requests: 0, minute_input_tokens: 0, day_requests: 0,
    ...googleRate.results.find(row => row.model === model),
    limits: Object.hasOwn(GOOGLE_FREE_TIER_LIMITS, model) ? GOOGLE_FREE_TIER_LIMITS[model] : null }));
  return { hour, day, today: today?.processed ?? 0, today_limited: today?.limited ?? 0,
    failed_items: failed?.n ?? 0,
    daily_limit: settings?.daily_limit ?? 0, daily_limit_reached: (today?.limited ?? 0) >= (settings?.daily_limit ?? 0),
    ai_paused: !!settings?.ai_paused, pause_reason: settings?.ai_pause_reason ?? null,
    unknown_usage_paths: unknownUsage?.unknown_usage_paths ? safeUsagePaths(JSON.parse(unknownUsage.unknown_usage_paths)) : [],
    cost_limit_1h: settings?.cost_limit_1h ?? 0, cost_limit_24h: settings?.cost_limit_24h ?? 0, google_rate,
    next_day_at: japanDayStart(now) + 86400000 };
}
