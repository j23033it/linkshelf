import { BUILTIN_PRICES, DEFAULT_MODEL, DEFAULT_PROVIDER, DEFAULT_THINKING_LEVEL, isThinkingLevel, japanDayStart, safeUsagePaths, tokenCost, validPrice, type Price, type Provider, type ThinkingLevel, type Tokens } from './model';
import { AI_BLOCKED_BY_DEDUPE } from '../dedupe';

export const MAX_AI_CALLS_PER_ITEM = 4;

export type Settings = {
  ai_provider: Provider | null;
  ai_model: string | null;
  ai_thinking_level: ThinkingLevel | null;
  ai_api_key_encrypted: string | null;
  ai_api_key_last4: string | null;
  daily_limit: number;
  cost_limit_1h: number;
  cost_limit_24h: number;
  ai_paused: number;
  ai_pause_reason: string | null;
  ai_config_version: number;
  ai_429_streak: number;
  tag_suggested_at: number;
};

export const getSettings = (db: D1Database) => db.prepare('SELECT * FROM settings WHERE id=1').first<Settings>();

export function activeAiConfig(settings: Settings | null) {
  if (!settings || !settings.ai_api_key_encrypted) return null;
  const provider = settings.ai_provider === DEFAULT_PROVIDER ? DEFAULT_PROVIDER : null;
  const model = settings.ai_model || DEFAULT_MODEL;
  const thinkingLevel: ThinkingLevel = isThinkingLevel(settings.ai_thinking_level) ? settings.ai_thinking_level : DEFAULT_THINKING_LEVEL;
  if (!provider || !model) return null;
  return { provider, model, thinkingLevel, encryptedKey: settings.ai_api_key_encrypted };
}

export async function modelPrice(db: D1Database, model: string): Promise<Price | null> {
  const override = await db.prepare(`SELECT input_per_mtok,cached_input_per_mtok,cache_write_per_mtok,output_per_mtok FROM ai_model_prices
    WHERE provider='google' AND model=?`).bind(model).first<Price>();
  // A stored override always wins and must pass the ordinary paid-price rules.
  if (override) return validPrice(override) ? override : null;
  const price = Object.hasOwn(BUILTIN_PRICES.google, model) ? BUILTIN_PRICES.google[model] : null;
  return validPrice(price) ? price : null;
}

export type Reservation = {
  id: string;
  operationId: string;
  itemId: string | null;
  model: string;
  input: number;
  output: number;
  cost: number;
  version: number;
  purpose: 'summary' | 'test' | 'tag_suggest';
  continuation?: boolean;
  targetId?: string | null;
};

// Each statement is conditional, and batch executes in one SQLite transaction.
// No read-then-write budget decisions in JS; concurrent admissions serialize in D1.
const candidate = `WITH candidate AS (
  SELECT * FROM settings WHERE id=1 AND ai_config_version=?11 AND (
    ?12 IN ('test','tag_suggest') OR EXISTS(SELECT 1 FROM items i WHERE i.id=?2 AND fetch_status='done' AND length(trim(content_text))>0
      AND NOT ${AI_BLOCKED_BY_DEDUPE('i')}
      AND ((?14 IS NULL AND i.quote_pending=0 AND i.quote_judged=0) OR (?14 IS NOT NULL AND i.quote_pending=1))
      AND ((?13=0 AND i.quote_target_id IS ?14) OR (?13=1 AND ((?14 IS NULL AND i.quote_target_id IS NULL) OR (?14 IS NOT NULL AND i.quote_target_id IS NOT NULL))))
      AND ((?13=0 AND status IN ('pending','failed') AND ai_retryable=1 AND retry_count<3 AND ai_claim_id IS NULL)
        OR (?13=1 AND status='processing' AND ai_claim_id=?3)))
  )
), budget AS (
  SELECT COALESCE(SUM(CASE WHEN created_at>?9-3600000 OR state='reserved' THEN estimated_cost ELSE 0 END),0) AS hour,
    COALESCE(SUM(estimated_cost),0) AS day FROM ai_usage WHERE created_at>?9-86400000 OR state='reserved'
), daily AS (
  SELECT COUNT(DISTINCT operation_id) AS n FROM ai_usage
  WHERE created_at>=?10 AND purpose='summary'
)`;

// Count active reservations even when a rolling window passes during a request.
const costsFit = `(candidate.cost_limit_1h>0 AND candidate.cost_limit_24h>0
  AND budget.hour+?8<=candidate.cost_limit_1h AND budget.day+?8<=candidate.cost_limit_24h)`;

// Successful admissions (including uncertain/failed calls) are the test slots.
// This predicate runs inside the same INSERT as the budget reservation.
const testsFit = `(?12!='test' OR (
  (SELECT COUNT(*) FROM ai_usage WHERE purpose='test' AND created_at>?9-60000)<3
  AND (SELECT COUNT(*) FROM ai_usage WHERE purpose='test' AND created_at>?9-3600000)<20))`;

// A repair shares the daily slot of its original summary.
const dailyFits = `(?12<>'summary' OR daily.n<daily_limit
  OR (?13=1 AND EXISTS(SELECT 1 FROM ai_usage WHERE operation_id=?3 AND purpose='summary' AND created_at>=?10)))`;

type AdmissionResult = 'reserved' | 'item_call_limit' | 'deferred';

export async function reserveUsageResult(db: D1Database, r: Reservation, now = Date.now()): Promise<AdmissionResult> {
  if (!Number.isFinite(r.cost) || r.cost <= 0) return 'deferred';
  const args = [
    r.id, r.itemId, r.operationId, DEFAULT_PROVIDER, r.model, r.input, r.output, r.cost,
    now, japanDayStart(now), r.version, r.purpose, Number(!!r.continuation), r.targetId ?? null,
  ];
  const inserted = db.prepare(`${candidate} INSERT INTO ai_usage
    (id,item_id,operation_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose,state,service_slot)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?12,'reserved','primary' FROM candidate,budget,daily
    WHERE ai_paused=0 AND daily_limit>0
      AND ${costsFit}
      AND ${testsFit}
      AND (?12 IN ('test','tag_suggest') OR EXISTS(SELECT 1 FROM items WHERE id=?2 AND ai_call_count<${MAX_AI_CALLS_PER_ITEM}))
      AND (?12='test' OR (SELECT COUNT(*) FROM ai_usage WHERE operation_id=?3)<2)
      AND ${dailyFits}`);
  const results = await db.batch<{ reason: string }>([
    inserted.bind(...args),
    db.prepare(`UPDATE items SET status='processing',ai_claim_id=?,ai_started_at=?,ai_runs=ai_runs+1,error=NULL,quote_judged=MAX(quote_judged,?)
      WHERE id=? AND NOT ${AI_BLOCKED_BY_DEDUPE('items')} AND EXISTS(SELECT 1 FROM ai_usage WHERE id=?) AND ?=0`)
      .bind(r.operationId, now, Number(r.targetId != null), r.itemId, r.id, Number(!!r.continuation)),
    db.prepare(`UPDATE items SET ai_call_count=ai_call_count+1 WHERE id=? AND EXISTS(SELECT 1 FROM ai_usage WHERE id=?)`)
      .bind(r.itemId, r.id),
    db.prepare(`${candidate} UPDATE settings SET ai_paused=1,ai_pause_reason='cost_limit'
      WHERE id=1 AND NOT EXISTS(SELECT 1 FROM ai_usage WHERE id=?1)
      AND EXISTS(SELECT 1 FROM candidate,budget,daily WHERE ai_paused=0
        AND ${dailyFits} AND NOT (${costsFit}))`).bind(...args),
    db.prepare(`SELECT CASE WHEN COALESCE((SELECT ai_call_count FROM items WHERE id=?),0)>=${MAX_AI_CALLS_PER_ITEM} THEN 'item_call_limit'
      ELSE 'deferred' END AS reason`).bind(r.itemId),
  ]);
  if (results[0].meta.changes > 0) return 'reserved';
  return results.at(-1)?.results[0]?.reason === 'item_call_limit' ? 'item_call_limit' : 'deferred';
}

export async function reserveUsage(db: D1Database, r: Reservation, now = Date.now()): Promise<boolean> {
  return await reserveUsageResult(db, r, now) === 'reserved';
}

export async function settleUsage(
  db: D1Database,
  id: string,
  usage: Tokens | null,
  price: Price,
  error: string | null = null,
  trackOutcome = true,
  unknownUsagePaths: string[] = [],
) {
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
      ELSE 'cost_limit' END
      WHERE id=1 AND (EXISTS(SELECT 1 FROM ai_usage WHERE id=?1 AND error='usage_unrecognized') OR ai_429_streak>=2
      OR (EXISTS(SELECT 1 FROM ai_usage WHERE id=?1) AND (
        (SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE created_at>?2 OR state='reserved')>cost_limit_1h OR
        (SELECT COALESCE(SUM(estimated_cost),0) FROM ai_usage WHERE created_at>?3 OR state='reserved')>cost_limit_24h)))`)
      .bind(id, Date.now() - 3600000, Date.now() - 86400000),
  ]);
  return results[0].results[0]?.error === 'usage_unrecognized' ? 'usage_unrecognized' : null;
}

export async function usageStatus(db: D1Database, now = Date.now()) {
  const dayStart = japanDayStart(now);
  const weekday = new Date(dayStart + 9 * 3600000).getUTCDay();
  const weekStart = dayStart - ((weekday + 6) % 7) * 86400000;
  const [hour, day, weekCost, today, settings, unknownUsage, failed] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens),0) AS input_tokens,COALESCE(SUM(cached_input_tokens),0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,COALESCE(SUM(unknown_tokens),0) AS unknown_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens,COALESCE(SUM(estimated_cost),0) AS estimated_cost,
      COALESCE(SUM(state='reserved'),0) AS reservations FROM ai_usage WHERE created_at>? OR state='reserved'`).bind(now - 3600000).first(),
    db.prepare(`SELECT COUNT(*) AS calls,COALESCE(SUM(input_tokens),0) AS input_tokens,COALESCE(SUM(cached_input_tokens),0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_tokens),0) AS cache_write_tokens,COALESCE(SUM(unknown_tokens),0) AS unknown_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens,COALESCE(SUM(estimated_cost),0) AS estimated_cost,
      COALESCE(SUM(state='reserved'),0) AS reservations FROM ai_usage WHERE created_at>? OR state='reserved'`).bind(now - 86400000).first(),
    db.prepare(`SELECT COALESCE(SUM(estimated_cost),0) AS cost FROM ai_usage
      WHERE created_at BETWEEN ? AND ?`).bind(weekStart, now).first<number>('cost'),
    db.prepare(`SELECT COUNT(DISTINCT operation_id) AS processed
      FROM ai_usage WHERE created_at>=? AND purpose='summary'`).bind(dayStart).first<{ processed: number }>(),
    getSettings(db),
    db.prepare(`SELECT unknown_usage_paths FROM ai_usage WHERE error='usage_unrecognized'
      ORDER BY created_at DESC,rowid DESC LIMIT 1`).first<{ unknown_usage_paths: string | null }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM items WHERE status='failed' OR fetch_status='failed'`).first<{ n: number }>(),
  ]);
  return {
    hour, day, week_cost: weekCost, today: today?.processed ?? 0, today_limited: today?.processed ?? 0,
    failed_items: failed?.n ?? 0,
    daily_limit: settings?.daily_limit ?? 0, daily_limit_reached: (today?.processed ?? 0) >= (settings?.daily_limit ?? 0),
    ai_paused: !!settings?.ai_paused, pause_reason: settings?.ai_pause_reason ?? null,
    unknown_usage_paths: unknownUsage?.unknown_usage_paths ? safeUsagePaths(JSON.parse(unknownUsage.unknown_usage_paths)) : [],
    cost_limit_1h: settings?.cost_limit_1h ?? 0, cost_limit_24h: settings?.cost_limit_24h ?? 0,
    next_day_at: dayStart + 86400000,
  };
}
