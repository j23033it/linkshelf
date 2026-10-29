import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { pacificDayStart } from '../src/server/ai/model';
import { usageStatus } from '../src/server/ai/store';

describe('Pacific day boundaries', () => {
  it.each([
    ['2026-07-01T20:00:00Z', '2026-07-01T07:00:00Z'],
    ['2026-12-01T20:00:00Z', '2026-12-01T08:00:00Z'],
    ['2026-03-08T09:59:00Z', '2026-03-08T08:00:00Z'],
    ['2026-03-08T10:01:00Z', '2026-03-08T08:00:00Z'],
    ['2026-03-09T07:00:00Z', '2026-03-09T07:00:00Z'],
    ['2026-11-01T08:59:00Z', '2026-11-01T07:00:00Z'],
    ['2026-11-01T10:01:00Z', '2026-11-01T07:00:00Z'],
    ['2026-11-02T08:00:00Z', '2026-11-02T08:00:00Z'],
  ])('%s starts at %s', (now, start) => {
    expect(pacificDayStart(Date.parse(now))).toBe(Date.parse(start));
  });
});

describe('Google rate usage', () => {
  it('counts all matching rows at the minute and Pacific day boundaries and deduplicates models', async () => {
    const now = Date.parse('2026-07-01T08:00:00Z'), start = Date.parse('2026-07-01T07:00:00Z');
    await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model='gemini-3.1-flash-lite',
      ai_fallback_provider='google',ai_fallback_model='custom' WHERE id=1`).run();
    const rows = [
      ['a', 'google', 'gemini-3.1-flash-lite', now - 1, 1250, 'reserved', 'test', 'fallback', 1],
      ['b', 'google', 'gemini-3.1-flash-lite', now - 60000, 10, 'settled', 'tag_suggest', 'primary', 0],
      ['c', 'google', 'gemini-3.1-flash-lite', start, 20, 'uncertain', 'summary', 'primary', 0],
      ['d', 'google', 'gemini-3.1-flash-lite', start - 1, 30, 'settled', 'summary', 'primary', 0],
      ['e', 'openai', 'gemini-3.1-flash-lite', now - 1, 40, 'settled', 'summary', 'primary', 0],
      ['f', 'google', 'other', now - 1, 50, 'settled', 'summary', 'primary', 0],
      ['g', 'google', 'custom', now - 1, 60, 'settled', 'tag_suggest', 'fallback', 0],
    ] as const;
    await env.DB.batch(rows.map(row => env.DB.prepare(`INSERT INTO ai_usage
      (id,provider,model,created_at,input_tokens,state,purpose,service_slot,exempt_limits,output_tokens,estimated_cost)
      VALUES(?,?,?,?,?,?,?,?,?,0,0)`).bind(...row)));
    const known = { model: 'gemini-3.1-flash-lite', minute_requests: 1, minute_input_tokens: 1250, day_requests: 3,
      limits: { rpm: 15, tpm: 250000, rpd: 500 } };
    expect((await usageStatus(env.DB, now)).google_rate).toEqual([known,
      { model: 'custom', minute_requests: 1, minute_input_tokens: 60, day_requests: 1, limits: null }]);
    await env.DB.prepare("UPDATE settings SET ai_fallback_model=ai_model WHERE id=1").run();
    expect((await usageStatus(env.DB, now)).google_rate).toEqual([known]);
    await env.DB.prepare("UPDATE settings SET ai_fallback_provider='engy' WHERE id=1").run();
    expect((await usageStatus(env.DB, now)).google_rate).toEqual([known]);
    await env.DB.prepare("UPDATE settings SET ai_model='__proto__' WHERE id=1").run();
    expect((await usageStatus(env.DB, now)).google_rate).toEqual([
      { model: '__proto__', minute_requests: 0, minute_input_tokens: 0, day_requests: 0, limits: null }]);
  });

  it('handles a missing settings row', async () => {
    await env.DB.prepare('DELETE FROM settings WHERE id=1').run();
    try { expect((await usageStatus(env.DB)).google_rate).toEqual([]); }
    finally { await env.DB.prepare('INSERT INTO settings(id) VALUES(1)').run(); }
  });
});
