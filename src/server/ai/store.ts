import { BUILTIN_PRICES, japanDayStart, tokenCost, validPrice, type Price, type Provider, type Tokens } from './model';

export type Settings = {
  ai_provider: Provider | null; ai_model: string | null; ai_api_key_encrypted: string | null; ai_api_key_last4: string | null;
  daily_limit: number; cost_limit_1h: number; cost_limit_24h: number; ai_paused: number; ai_pause_reason: string | null;
  ai_config_version: number; ai_429_streak: number;
};
export const getSettings = (db: D1Database) => db.prepare('SELECT * FROM settings WHERE id=1').first<Settings>();
export async function modelPrice(db: D1Database, provider: Provider, model: string): Promise<Price | null> {
  const price = await db.prepare(`SELECT input_per_mtok,cached_input_per_mtok,cache_write_per_mtok,output_per_mtok FROM ai_model_prices
    WHERE provider=? AND model=?`).bind(provider, model).first<Price>()
    ?? (Object.hasOwn(BUILTIN_PRICES[provider], model) ? BUILTIN_PRICES[provider][model] : null);
  return validPrice(price) ? price : null;
}
export type Reservation = {
  id: string; operationId: string; itemId: string | null; provider: Provider; model: string;
  input: number; output: number; cost: number; version: number; purpose: 'summary' | 'test'; continuation?: boolean;
};
// Each statement is conditional, and batch executes in one SQLite transaction.
// No read-then-write budget decisions in JS; concurrent admissions serialize in D1.
const candidate = `WITH candidate AS (
  SELECT s.*, CASE WHEN ?12='summary' AND (
    (?13=0 AND EXISTS(SELECT 1 FROM items WHERE id=?2 AND source='karakeep' AND ai_runs=0)) OR
    (?13=1 AND EXISTS(SELECT 1 FROM ai_usage WHERE operation_id=?3 AND exempt_limits=1))
  ) THEN 1 ELSE 0 END AS exempt
  FROM settings s WHERE id=1 AND ai_config_version=?11 AND (
    ?12='test' OR EXISTS(SELECT 1 FROM items WHERE id=?2 AND fetch_status='done' AND length(trim(content_text))>0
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
const costsFit = `candidate.cost_limit_1h>0 AND candidate.cost_limit_24h>0
  AND budget.hour+?8<=candidate.cost_limit_1h AND budget.day+?8<=candidate.cost_limit_24h`;
// Successful admissions (including uncertain/failed calls) are the test slots.
// This predicate runs inside the same INSERT as the budget reservation.
const testsFit = `(?12!='test' OR (daily_limit>0
  AND (SELECT COUNT(*) FROM ai_usage WHERE purpose='test' AND created_at>?9-60000)<3
  AND (SELECT COUNT(*) FROM ai_usage WHERE purpose='test' AND created_at>?9-3600000)<20))`;
export async function reserveUsage(db: D1Database, r: Reservation, now = Date.now()): Promise<boolean> {
  if (!Number.isFinite(r.cost) || r.cost <= 0) return false;
  const args = [r.id, r.itemId, r.operationId, r.provider, r.model, r.input, r.output, r.cost,
    now, japanDayStart(now), r.version, r.purpose, Number(!!r.continuation)];
  const inserted = db.prepare(`${candidate} INSERT INTO ai_usage
    (id,item_id,operation_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose,state,exempt_limits)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?12,'reserved',candidate.exempt FROM candidate,budget,daily
    WHERE (ai_paused=0 OR (candidate.exempt=1 AND COALESCE(ai_pause_reason,'cost_limit')='cost_limit'))
      AND (candidate.exempt=1 OR (${costsFit}))
      AND ${testsFit}
      AND (candidate.exempt=1 OR ?12='test' OR ?13=1 OR daily.n<daily_limit)`);
  const results = await db.batch([
    inserted.bind(...args),
    db.prepare(`UPDATE items SET status='processing',ai_claim_id=?,ai_started_at=?,ai_runs=ai_runs+1,error=NULL
      WHERE id=? AND EXISTS(SELECT 1 FROM ai_usage WHERE id=?) AND ?=0`)
      .bind(r.operationId, now, r.itemId, r.id, Number(!!r.continuation)),
    db.prepare(`${candidate} UPDATE settings SET ai_paused=1,ai_pause_reason='cost_limit'
      WHERE id=1 AND NOT EXISTS(SELECT 1 FROM ai_usage WHERE id=?1)
      AND EXISTS(SELECT 1 FROM candidate,budget,daily WHERE candidate.exempt=0 AND ai_paused=0
        AND (?12='test' OR ?13=1 OR daily.n<daily_limit) AND NOT (${costsFit}))`).bind(...args),
  ]);
  return results[0].meta.changes > 0;
}

export async function settleUsage(db: D1Database, id: string, usage: Tokens | null, price: Price, error: string | null = null) {
  const cost = usage ? tokenCost(usage, price) : null;
  const results = await db.batch<{ error: string | null }>([
    db.prepare(`UPDATE ai_usage SET input_tokens=COALESCE(?,input_tokens),output_tokens=COALESCE(?,output_tokens),
      cached_input_tokens=?,cache_write_tokens=?,unknown_tokens=0,
      estimated_cost=CASE WHEN ?5='usage_unrecognized' OR ?6>estimated_cost THEN estimated_cost ELSE COALESCE(?6,estimated_cost) END,
      state=CASE WHEN ?5='usage_unrecognized' OR ?6>estimated_cost THEN 'uncertain' ELSE ?7 END,
      error=CASE WHEN ?5='usage_unrecognized' OR ?6>estimated_cost THEN 'usage_unrecognized' ELSE ?5 END
      WHERE id=?8 AND state IN ('reserved','uncertain') AND COALESCE(error,'')!='usage_unrecognized' RETURNING error`)
      .bind(usage?.input ?? null, usage?.output ?? null, usage?.cached ?? 0, usage?.cacheWrite ?? 0,
        error, cost, usage ? 'settled' : 'uncertain', id),
    db.prepare(`UPDATE settings SET ai_429_streak=CASE WHEN ai_pause_reason IN ('gateway_429','usage_unrecognized') THEN ai_429_streak
      WHEN ?='gateway_429' THEN ai_429_streak+1 ELSE 0 END WHERE id=1`)
      .bind(error),
    db.prepare(`UPDATE settings SET ai_paused=1,ai_pause_reason=CASE
      WHEN ai_pause_reason='usage_unrecognized' OR EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND error='usage_unrecognized') THEN 'usage_unrecognized'
      WHEN ai_pause_reason='gateway_429' OR ai_429_streak>=2 THEN 'gateway_429' ELSE 'cost_limit' END
      WHERE id=1 AND (EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND error='usage_unrecognized') OR ai_429_streak>=2
      OR (EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND exempt_limits=0) AND (
        (SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE created_at>?2 OR state='reserved')>cost_limit_1h OR
        (SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE created_at>?3 OR state='reserved')>cost_limit_24h)))`)
      .bind(id, Date.now() - 3600000, Date.now() - 86400000),
  ]);
  return results[0].results[0]?.error === 'usage_unrecognized' ? 'usage_unrecognized' : null;
}

export async function usageStatus(db: D1Database, now = Date.now()) {
  const [hour, day, today, settings] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens),0) AS input_tokens,COALESCE(SUM(cached_input_tokens),0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,COALESCE(SUM(unknown_tokens),0) AS unknown_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens,COALESCE(SUM(estimated_cost),0) AS estimated_cost,
      COALESCE(SUM(state='reserved'),0) AS reservations FROM ai_usage WHERE created_at>? OR state='reserved'`).bind(now - 3600000).first(),
    db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens),0) AS input_tokens,COALESCE(SUM(cached_input_tokens),0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,COALESCE(SUM(unknown_tokens),0) AS unknown_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens,COALESCE(SUM(estimated_cost),0) AS estimated_cost,
      COALESCE(SUM(state='reserved'),0) AS reservations FROM ai_usage WHERE created_at>? OR state='reserved'`).bind(now - 86400000).first(),
    db.prepare(`SELECT COUNT(DISTINCT operation_id) AS processed,COUNT(DISTINCT CASE WHEN exempt_limits=0 THEN operation_id END) AS limited
      FROM ai_usage WHERE created_at>=? AND purpose='summary'`).bind(japanDayStart(now)).first<{ processed: number; limited: number }>(),
    getSettings(db),
  ]);
  return { hour, day, today: today?.processed ?? 0, today_limited: today?.limited ?? 0,
    daily_limit: settings!.daily_limit, daily_limit_reached: (today?.limited ?? 0) >= settings!.daily_limit,
    ai_paused: !!settings!.ai_paused, pause_reason: settings!.ai_pause_reason,
    cost_limit_1h: settings!.cost_limit_1h, cost_limit_24h: settings!.cost_limit_24h,
    next_day_at: japanDayStart(now) + 86400000 };
}
