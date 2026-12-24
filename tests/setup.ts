import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach } from 'vitest';

beforeAll(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
beforeEach(async () => {
  // Vitest 4's Workers pool uses explicit cleanup instead of isolated storage.
  await env.DB.batch([
    ...['webauthn_challenges', 'mobile_auth_codes', 'sessions', 'passkeys', 'api_tokens', 'auth_failures', 'auth_options', 'items', 'tag_aliases', 'tags', 'lists', 'ai_usage', 'ai_model_prices']
      .map(table => env.DB.prepare(`DELETE FROM ${table}`)),
  ]);
  await env.DB.prepare(`UPDATE settings SET ai_provider='google',ai_model='gemini-helium',ai_thinking_level='low',
    ai_api_key_encrypted=NULL,ai_api_key_last4=NULL,
    daily_limit=100,cost_limit_1h=0.5,cost_limit_24h=2,ai_paused=0,ai_pause_reason=NULL,ai_429_streak=0,ai_config_version=0,
    fx_cooldown_until=0,migration_requeued_at=NULL,ai_fallback_provider=NULL,ai_fallback_model=NULL,
    ai_fallback_api_key_encrypted=NULL,ai_fallback_api_key_last4=NULL,ai_primary_cooldown_until=0,migration_exempt_reserved_cost=0,
    tag_suggested_at=0`).run();
});
