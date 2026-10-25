import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach } from 'vitest';

beforeAll(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
beforeEach(async () => {
  // Vitest 4's Workers pool uses explicit cleanup instead of isolated storage.
  await env.DB.batch([
    ...['webauthn_challenges', 'sessions', 'passkeys', 'api_tokens', 'auth_failures', 'auth_options', 'items', 'tags', 'lists', 'ai_usage']
      .map(table => env.DB.prepare(`DELETE FROM ${table}`)),
  ]);
});
