import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MODELS } from '../src/server/ai/model';

describe('0008 AI fallback migration', () => {
  it('copies all existing primary configuration and prices while preserving usage and pause/cooldown state', async () => {
    const db = env.LEGACY_DB;
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter(m => !m.name.startsWith('0008') && !m.name.startsWith('0011') && !m.name.startsWith('0013')));
    await db.prepare(`UPDATE settings SET ai_provider='deepseek',ai_model='custom-model',ai_api_key_encrypted='fixture-ciphertext',
      ai_api_key_last4='1234',daily_limit=17,cost_limit_1h=0.25,cost_limit_24h=0.75,price_input_per_mtok=1.5,
      price_output_per_mtok=2.5,ai_paused=1,ai_config_version=7,ai_pause_reason='gateway_429',ai_429_streak=2,
      migration_requeued_at=12345,fx_cooldown_until=56789`).run();
    await db.prepare(`INSERT INTO ai_model_prices VALUES('deepseek','custom-model',0.5,0.01,0.5,2)`).run();
    await db.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('legacy-item','https://example.com/legacy','https://example.com/legacy','web','karakeep',123)`).run();
    await db.prepare(`INSERT INTO ai_usage(id,item_id,provider,model,input_tokens,output_tokens,estimated_cost,created_at,operation_id,state,exempt_limits)
      VALUES('legacy','legacy-item','deepseek','custom-model',100,10,0.1,123,'legacy-operation','uncertain',1)`).run();
    const before = (await db.prepare('SELECT * FROM settings').first())!;
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    expect(await db.prepare('SELECT * FROM settings').first()).toEqual({ ...before,
      ai_fallback_provider: 'engy', ai_fallback_model: DEFAULT_MODELS.engy, ai_fallback_api_key_encrypted: null,
      ai_fallback_api_key_last4: null, ai_primary_cooldown_until: 0, migration_exempt_reserved_cost: 0.1, tag_suggested_at: 0 });
    expect(await db.prepare('SELECT ai_call_count FROM items WHERE id=?').bind('legacy-item').first('ai_call_count')).toBe(1);
    expect(await db.prepare('SELECT read_at,favorited_at FROM items WHERE id=?').bind('legacy-item').first())
      .toEqual({ read_at: 123, favorited_at: null });
    await expect(db.prepare('UPDATE items SET ai_call_count=-1').run()).rejects.toThrow();
    await expect(db.prepare('UPDATE settings SET migration_exempt_reserved_cost=-1').run()).rejects.toThrow();
    expect(await db.prepare('SELECT * FROM ai_model_prices').first()).toEqual({ provider: 'deepseek', model: 'custom-model', input_per_mtok: 0.5,
      cached_input_per_mtok: 0.01, cache_write_per_mtok: 0.5, output_per_mtok: 2 });
    expect(await db.prepare('SELECT estimated_cost,state,service_slot,operation_id FROM ai_usage').first()).toEqual({ estimated_cost: 0.1, state: 'uncertain', service_slot: 'primary', operation_id: 'legacy-operation' });
    await db.prepare(`UPDATE settings SET ai_provider='engy',ai_fallback_provider=NULL`).run();
    await db.prepare(`INSERT INTO ai_model_prices VALUES('engy','custom-model',0.03,0.006,0.03,0.12)`).run();
    await expect(db.prepare(`UPDATE settings SET ai_provider='invalid'`).run()).rejects.toThrow();
    await expect(db.prepare(`UPDATE settings SET ai_fallback_provider='invalid'`).run()).rejects.toThrow();
    await expect(db.prepare(`UPDATE settings SET ai_primary_cooldown_until=-1`).run()).rejects.toThrow();
    await expect(db.prepare(`INSERT INTO ai_model_prices VALUES('engy','bad-price',0,0,0,0)`).run()).rejects.toThrow();
    await db.prepare('DELETE FROM settings').run();
    await db.prepare('INSERT INTO settings(id) VALUES(1)').run();
    expect(await db.prepare('SELECT ai_provider,ai_model,ai_fallback_provider,ai_fallback_model FROM settings').first())
      .toEqual({ ai_provider: 'google', ai_model: 'gemini-2.5-flash-lite', ai_fallback_provider: 'engy', ai_fallback_model: DEFAULT_MODELS.engy });
  });
});
