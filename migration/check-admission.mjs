// Rehearse admission on a disposable copy of the actual generated import.
// No persistent DB changes, external fetches, queue bindings or AI calls.
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { readD1Migrations } from '@cloudflare/vitest-plugin';

const root = fileURLToPath(new URL('../', import.meta.url));
let mf;
try {
  if (process.argv.length !== 3) throw new Error('invalid_arguments');
  const directory = path.resolve(process.argv[2]);
  const files = (await readdir(directory)).filter(name => /^import-\d+\.sql$/.test(name)).sort();
  if (!files.length) throw new Error('import_files_missing');
  const bundled = await build({ stdin: { resolveDir: root, contents: `
    import { requeuePending } from './src/server/jobs.ts';
    import { reserveUsage } from './src/server/ai/store.ts';
    export default { async fetch(request, env) {
      globalThis.fetch = async () => { throw new Error('External calls disabled'); };
      let sent = 0;
      const runtime = { ...env, JOBS: { async sendBatch(messages) { sent += messages.length; } } };
      await env.DB.prepare(\`UPDATE settings SET ai_provider='openai',ai_model='gpt-6-luna',ai_api_key_encrypted='unused-fixture',
        daily_limit=0,cost_limit_1h=0,cost_limit_24h=0,ai_paused=1,ai_pause_reason='cost_limit'\`).run();
      const counts = [];
      for (let i=0;i<20;i++) { const n = await requeuePending(runtime,25,Date.now(),'karakeep'); counts.push(n); if (!n) break; }
      const ready = (await env.DB.prepare(\`SELECT id FROM items WHERE source='karakeep' AND fetch_status='done'\`).all()).results;
      let first = 0, later = 0, stopped = 0;
      for (const row of ready) {
        const r = { id: crypto.randomUUID(),operationId: crypto.randomUUID(),itemId:row.id,provider:'openai',model:'gpt-6-luna',
          input:100,output:100,cost:0.1,version:0,purpose:'summary' };
        first += Number(await reserveUsage(env.DB,r));
        await env.DB.prepare(\`UPDATE items SET status='pending',ai_claim_id=NULL,ai_started_at=NULL WHERE id=?\`).bind(row.id).run();
        later += Number(await reserveUsage(env.DB,{...r,id:crypto.randomUUID(),operationId:crypto.randomUUID()}));
        await env.DB.prepare(\`UPDATE items SET ai_runs=0 WHERE id=?\`).bind(row.id).run();
      }
      await env.DB.prepare(\`UPDATE settings SET ai_pause_reason='gateway_429'\`).run();
      for (const row of ready) stopped += Number(await reserveUsage(env.DB,{id:crypto.randomUUID(),operationId:crypto.randomUUID(),itemId:row.id,
        provider:'openai',model:'gpt-6-luna',input:100,output:100,cost:0.1,version:0,purpose:'summary'}));
      return Response.json({queue_batches:counts,queue_messages:sent,ready_items:ready.length,first_admitted:first,later_admitted:later,
        gateway_stop_admitted:stopped,external_calls:0});
    } };
  ` }, bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', external: ['node:*', 'cloudflare:*'] });
  mf = new Miniflare({ workers: [{ config: { name: 'migration-admission', compatibilityDate: '2026-10-19', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: bundled.outputFiles[0].text } } },
    env: { DB: { type: 'd1', name: 'migration-copy' }, ...Object.fromEntries(Object.entries({ CF_ACCOUNT_ID: 'fixture', AI_GATEWAY_ID: 'fixture', CF_AIG_TOKEN: 'fixture' })
      .map(([name, value]) => [name, { type: 'text', value }])) },
  } }], port: 0, telemetry: { enabled: false } });
  const db = await mf.getD1Database('DB');
  for (const migration of await readD1Migrations(path.join(root, 'migrations'))) {
    for (const sql of migration.queries) await db.prepare(sql).run();
  }
  // D1 exec's line parser cannot handle arbitrary imported text; use Wrangler's
  // SQL splitter, the same parser used for local --file imports.
  const { unstable_splitSqlQuery } = await import('wrangler');
  for (const file of files) for (const sql of unstable_splitSqlQuery(await readFile(path.join(directory, file), 'utf8'))) await db.prepare(sql).run();
  const response = await mf.dispatchFetch('http://admission.test/');
  if (!response.ok) throw new Error('rehearsal_failed');
  const result = await response.json();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ready_items || result.first_admitted !== result.ready_items || result.later_admitted || result.gateway_stop_admitted
    || result.queue_batches.at(-1) !== 0 || result.queue_batches.some(n => n > 25)) throw new Error('admission_assertion_failed');
} catch {
  console.error('admission_check_failed: inspect implementation locally; private data/errors are suppressed');
  process.exitCode = 1;
} finally { await mf?.dispose(); }
