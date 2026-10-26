import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { unstable_readConfig } from 'wrangler';

// Read runtime settings without preloading main before the WebAuthn mocks.
const config = unstable_readConfig({ config: './wrangler.jsonc' });

export default defineConfig({
  plugins: [cloudflareTest({
    remoteBindings: false,
    miniflare: {
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      d1Databases: ['DB', 'LEGACY_DB'],
      bindings: { TEST_MIGRATIONS: await readD1Migrations('./migrations') },
    },
  })],
  test: { include: ['tests/**/*.test.ts'], setupFiles: ['tests/setup.ts'] },
});
