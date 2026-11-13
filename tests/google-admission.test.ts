import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { reserveUsageResult } from '../src/server/ai/store';

const now = Date.parse('2026-07-01T08:00:00Z');
const insert = (id: string, at: number) => env.DB.prepare(`INSERT INTO ai_usage(id,operation_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose,state) VALUES(?,?,'google','gemini-3.1-flash-lite',1,1,0,?,'test','settled')`).bind(id,id,at).run();
const reservation = (id: string) => ({ id, operationId: id, itemId: null, provider: 'google' as const, model: 'gemini-3.1-flash-lite', input: 10, output: 10, cost: 0, version: 0, purpose: 'tag_suggest' as const, accounting: 'google_free_tier' as const });
describe('atomic Google free tier admission', () => {
  it('permits only one of two concurrent reservations in the last minute slot', async () => {
    await Promise.all(Array.from({length:14},(_,i) => insert(`u${i}`,now-1000-i)));
    const results = await Promise.all([reserveUsageResult(env.DB,reservation('a'),now),reserveUsageResult(env.DB,reservation('b'),now)]);
    expect(results.filter(x => x === 'reserved')).toHaveLength(1);
    expect(results.filter(x => typeof x === 'object' && x.reason === 'primary_rate' && x.retryAt === now - 1013 + 61000)).toHaveLength(1);
    expect(await reserveUsageResult(env.DB,reservation('c'),now+60001)).toBe('reserved');
  });
  it('enforces the Pacific day limit and reopens at local midnight', async () => {
    await env.DB.batch(Array.from({length:500},(_,i) => env.DB.prepare(`INSERT INTO ai_usage(id,operation_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,purpose,state) VALUES(?,?,'google','gemini-3.1-flash-lite',1,1,0,?,'test','settled')`).bind(`u${i}`,`u${i}`,now-120000)));
    expect(await reserveUsageResult(env.DB,reservation('a'),now)).toEqual({ reason: 'primary_daily', retryAt: Date.parse('2026-07-02T07:00:00Z') });
    expect(await reserveUsageResult(env.DB,reservation('b'),Date.parse('2026-07-02T07:00:00Z'))).toBe('reserved');
  });
});
