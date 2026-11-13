import type { Bindings, Job } from './types';
import { fetchItemContent, recoverFetching } from './content';
import { fetchWeb } from './content/web';
import { processItem, recoverProcessing } from './ai/process';
import { getSettings, MIGRATION_EXEMPT_BUDGET_USD } from './ai/store';
import { japanDayStart } from './ai/model';
import { gatewayReady } from './ai/gateway';
import { dedupeSweep, AI_BLOCKED_BY_DEDUPE } from './dedupe';
import type { Fetcher } from './content/http';

export const REQUEUE_LIMIT = 100;
export const QUEUE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const RETRY_DELAY_SECONDS = 60;
export const MIGRATION_X_INTERVAL_SECONDS = 5;

// D1 is the durable backlog. Mark before sending so a fast consumer cannot have
// its next-stage timestamp overwritten by a producer completing later.
export async function enqueueJob(env: Bindings, job: Job): Promise<void> {
  const stamp = Date.now();
  const claim = await env.DB.prepare(`UPDATE items SET job_enqueued_at=? WHERE id=?
    AND (job_enqueued_at IS NULL OR job_enqueued_at<=?)
    ${job.type === 'ai' ? `AND NOT ${AI_BLOCKED_BY_DEDUPE('items')}` : ''}`)
    .bind(stamp, job.itemId, stamp - QUEUE_RETENTION_MS).run();
  if (!claim.meta.changes) return;
  try { await env.JOBS.send(job); }
  catch {
    await env.DB.prepare('UPDATE items SET job_enqueued_at=NULL WHERE id=? AND job_enqueued_at=?').bind(job.itemId, stamp).run();
    console.warn('job_enqueue_failed');
  }
}

export async function consumeJobs(batch: MessageBatch<Job>, env: Bindings, fetcher: Fetcher = fetch): Promise<void> {
  for (const message of batch.messages) {
    const job = message.body;
    if (!job || !['fetch', 'ai', 'thumbnail'].includes(job.type) || typeof job.itemId !== 'string' || !job.itemId || job.itemId.length > 200) {
      message.ack(); continue;
    }
    if (job.type === 'thumbnail') {
      try {
        const item = await env.DB.prepare("SELECT canonical_url FROM items WHERE id=? AND kind='web' AND fetch_status='done' AND thumbnail_checked_at IS NOT NULL").bind(job.itemId).first<{canonical_url: string}>();
        const claimed = item && await env.DB.prepare('INSERT OR IGNORE INTO thumbnail_attempts(item_id) VALUES(?)').bind(job.itemId).run();
        if (item && claimed?.meta.changes) {
          const content = await fetchWeb(item.canonical_url, fetcher, undefined, true);
          await env.DB.prepare("UPDATE items SET thumbnail_url=? WHERE id=? AND kind='web' AND fetch_status='done'").bind(content.thumbnail ?? null, job.itemId).run();
        }
      } catch { /* A thumbnail check is attempted at most once. */ }
      message.ack(); continue;
    }
    try {
      const result = job.type === 'fetch'
        ? await fetchItemContent(env.DB, job.itemId, fetcher, env.AI)
        : await processItem(env, job.itemId, fetcher);
      if (typeof result === 'object') {
        // Queue delivery limits still apply. Release the marker on the last
        // delivery so Cron can recover the item without spending fetch attempts.
        if (message.attempts >= 3) await clearEnqueued(env, job.itemId);
        message.retry({ delaySeconds: result.retryAfterSeconds });
      } else if (result === 'retry') {
        // Per-item counters are authoritative, independently of deliveries.
        if (message.attempts >= 3) await clearEnqueued(env, job.itemId);
        message.retry({ delaySeconds: RETRY_DELAY_SECONDS * Math.min(message.attempts, 5) });
      } else if (result === 'merged') {
        // The fetched item was deleted by a merge; its survivor owns the AI work.
        message.ack();
      } else {
        if (result === 'deferred' || result === 'failed') await clearEnqueued(env, job.itemId);
        if (job.type === 'fetch' && result === 'done') await enqueueJob(env, { type: 'ai', itemId: job.itemId });
        message.ack();
      }
    } catch {
      if (message.attempts >= 3) await clearEnqueued(env, job.itemId);
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    }
  }
}

const clearEnqueued = (env: Bindings, id: string) => env.DB.prepare('UPDATE items SET job_enqueued_at=NULL WHERE id=?').bind(id).run();

// Shared by Cron, /resume and the stage-7 importer. One bounded sendBatch; no
// content/AI calls. Atomic selection avoids duplicate concurrent sweep sends.
export async function requeuePending(env: Bindings, limit = REQUEUE_LIMIT, now = Date.now(), source?: 'karakeep'): Promise<number> {
  if (!Number.isFinite(limit)) return 0;
  limit = Math.max(0, Math.min(REQUEUE_LIMIT, Math.floor(limit)));
  if (!limit) return 0;
  await recoverProcessing(env.DB, now, limit);
  await recoverFetching(env.DB, now, limit);
  const settings = await getSettings(env.DB);
  const ready = !!(settings?.ai_provider && settings.ai_model && settings.ai_api_key_encrypted && gatewayReady(env));
  const rows = await env.DB.prepare(`UPDATE items SET job_enqueued_at=?1 WHERE id IN (
    SELECT id FROM items WHERE (?9 IS NULL OR source=?9) AND (job_enqueued_at IS NULL OR job_enqueued_at<=?2) AND (
      (fetch_status IN ('pending','failed') AND fetch_retryable=1 AND fetch_attempts<3
        AND (kind!='x' OR (SELECT fx_cooldown_until FROM settings WHERE id=1)<=?1)
        AND (fetch_error IS NULL OR fetch_error!='unsupported_x_url')) OR
      (?3=1 AND fetch_status='done' AND length(trim(content_text))>0 AND status IN ('pending','failed')
        AND ai_retryable=1 AND retry_count<3 AND ai_claim_id IS NULL AND NOT ${AI_BLOCKED_BY_DEDUPE('items')} AND (
          (quote_target_id IS NULL AND source='karakeep' AND ai_runs=0 AND COALESCE(?4,'cost_limit')='cost_limit'
            AND (SELECT migration_exempt_reserved_cost FROM settings WHERE id=1)<${MIGRATION_EXEMPT_BUDGET_USD}) OR
          (?5=0 AND (SELECT COUNT(DISTINCT operation_id) FROM ai_usage
            WHERE created_at>=?6 AND purpose='summary' AND exempt_limits=0)<?7)))
    ) ORDER BY COALESCE(job_enqueued_at,0),created_at,id LIMIT ?8
  ) RETURNING id,kind,source,CASE WHEN fetch_status='done' THEN 'ai' ELSE 'fetch' END AS type`)
    .bind(now, now - QUEUE_RETENTION_MS, Number(ready), settings?.ai_pause_reason ?? null,
      settings?.ai_paused ?? 0, japanDayStart(now), settings?.daily_limit ?? 0, limit, source ?? null).all<{ id: string; type: Job['type']; kind: string; source: string }>();
  if (!rows.results.length) return 0;
  try {
    let xIndex = 0;
    await env.JOBS.sendBatch(rows.results.map(row => ({ body: { type: row.type, itemId: row.id },
      ...(row.type === 'fetch' && row.kind === 'x' && row.source === 'karakeep'
        ? { delaySeconds: xIndex++ * MIGRATION_X_INTERVAL_SECONDS } : {}) })));
    return rows.results.length;
  } catch {
    const ids = JSON.stringify(rows.results.map(row => row.id));
    await env.DB.prepare(`UPDATE items SET job_enqueued_at=NULL WHERE job_enqueued_at=? AND id IN (SELECT value FROM json_each(?))`)
      .bind(now, ids).run();
    console.warn('job_batch_enqueue_failed');
    return 0;
  }
}

export async function enqueueThumbnails(env: Bindings, now = Date.now()): Promise<number> {
  const rows = await env.DB.prepare("UPDATE items SET thumbnail_checked_at=? WHERE id IN (SELECT id FROM items WHERE kind='web' AND fetch_status='done' AND thumbnail_checked_at IS NULL ORDER BY created_at,id LIMIT 20) RETURNING id").bind(now).all<{id: string}>();
  if (!rows.results.length) return 0;
  try { await env.JOBS.sendBatch(rows.results.map(row => ({ body: { type: 'thumbnail' as const, itemId: row.id } }))); return rows.results.length; }
  catch { await env.DB.prepare('UPDATE items SET thumbnail_checked_at=NULL WHERE thumbnail_checked_at=? AND id IN (SELECT value FROM json_each(?))').bind(now, JSON.stringify(rows.results.map(row => row.id))).run(); return 0; }
}

export async function runScheduled(env: Bindings): Promise<void> {
  // Merge first so duplicates already saved are not sent to AI in this sweep.
  // Existing tag keys and duplicate groups are cleaned once at deploy time by
  // migration/cleanup-existing.ts; dedupeSweep remains only as a safety net.
  await dedupeSweep(env.DB);
  await requeuePending(env);
  await enqueueThumbnails(env);
}
