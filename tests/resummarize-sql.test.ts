import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import sql from '../scripts/resummarize-all.sql?raw';
import { requestResummary } from '../src/server/ai/routes';
import { mockQueue } from './queue-mock';
import type { Bindings } from '../src/server/types';

describe('bulk resummary SQL', () => {
  it('updates eligible done rows like the individual request and leaves excluded rows unchanged', async () => {
    const make = (id: string, status: string, judged: number, target: string | null, error: string | null) => env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,status,quote_judged,quote_target_id,error,retry_count,ai_runs,ai_call_count,job_enqueued_at,dedupe_key) VALUES(?,?,?,'web','web',1,?,?,?,?,2,2,3,123,?)`).bind(id,`https://example.com/${id}`,`https://example.com/${id}`,status,judged,target,error,`web:example.com/${id}`).run();
    await make('manual','done',0,null,null); await make('bulk','done',0,null,null);
    await make('judged','done',1,null,null); await make('cycle','done',0,null,'quote_cycle'); await make('pending','pending',0,null,null);
    const before = await env.DB.prepare("SELECT * FROM items WHERE id IN ('judged','cycle','pending') ORDER BY id").all();
    const bindings = { ...env, JOBS: mockQueue() } as unknown as Bindings;
    expect(await requestResummary(bindings, 'manual')).toMatchObject({ ok: true });
    // enqueueJob adds a timestamp; the SQL intentionally leaves it for Cron.
    await env.DB.prepare("UPDATE items SET job_enqueued_at=NULL WHERE id='manual'").run();
    const manual = await env.DB.prepare("SELECT status,retry_count,error,ai_claim_id,ai_started_at,ai_retryable,ai_runs,ai_call_count,job_enqueued_at FROM items WHERE id='manual'").first();
    await env.DB.exec(sql.replace(/\s+/g, ' ').trim());
    expect(await env.DB.prepare("SELECT status,retry_count,error,ai_claim_id,ai_started_at,ai_retryable,ai_runs,ai_call_count,job_enqueued_at FROM items WHERE id='bulk'").first()).toEqual(manual);
    expect((await env.DB.prepare("SELECT * FROM items WHERE id IN ('judged','cycle','pending') ORDER BY id").all()).results).toEqual(before.results);
  });
});
