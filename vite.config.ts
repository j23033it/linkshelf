import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { cloudflare } from '@cloudflare/vite-plugin';

export default defineConfig(({ command }) => ({
  plugins: [preact(), cloudflare({
    remoteBindings: false,
    config: command === 'serve' ? {
      vars: { RP_ID: 'localhost', APP_ORIGIN: 'http://localhost:5173' },
    } : undefined,
  })],
  server: { port: 5173, strictPort: true },
}));
