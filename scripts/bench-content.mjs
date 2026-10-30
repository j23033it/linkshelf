// Windows-only isolated local workerd CPU benchmark. No cloud bindings or network fetches.
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readD1Migrations } from '@cloudflare/vitest-plugin';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.platform !== 'win32') throw new Error('This benchmark reads Windows workerd process CPU counters.');
const counters = () => {
  const value = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command',
    '@(Get-Process -Name workerd -ErrorAction SilentlyContinue | Select-Object Id,CPU) | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true }).trim() || '[]');
  return Array.isArray(value) ? value : [value];
};
const previous = new Set(counters().map(row => row.Id));
const bundled = await build({
  stdin: { resolveDir: root, contents: `
    import { fetchWeb } from './src/server/content/web.ts';
    import { processItem } from './src/server/ai/process.ts';
    import { encrypt } from './src/server/crypto.ts';
    let snapshot; // Benchmark fixtures only, never application request state.
    const sizes = [512 * 1024, 1024 * 1024 - 100];
    export default { async fetch(request, env) {
      const url = new URL(request.url);
      const kind = url.searchParams.get('kind') || 'dense';
      const size = kind === 'pdf' ? [1024 * 1024, 2 * 1024 * 1024 - 100][Number(url.searchParams.get('size')) || 0]
        : sizes[Number(url.searchParams.get('size')) || 0];
      const mode = url.searchParams.get('mode') || 'fallback';
      const repeats = Number(url.searchParams.get('repeats') || 1);
      if (kind === 'ai') {
        const vision = mode.startsWith('google-vision');
        const provider = vision ? 'google' : mode.startsWith('deepseek') ? 'deepseek' : 'openai';
        if (url.pathname === '/setup') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM items'), env.DB.prepare('DELETE FROM ai_usage'),
            env.DB.prepare('DELETE FROM tags'), env.DB.prepare('DELETE FROM lists'),
            env.DB.prepare(\`UPDATE settings SET ai_provider=?,ai_model=?,ai_api_key_encrypted=?,daily_limit=100000,
              cost_limit_1h=100000,cost_limit_24h=100000,ai_paused=0,ai_pause_reason=NULL\`)
              .bind(provider, vision ? 'gemini-3.1-flash-lite' : provider === 'deepseek' ? 'deepseek-flash' : 'gpt-6-luna', await encrypt('mock-provider-key', env.ENCRYPTION_KEY)),
          ]);
          const tagCount = Number(url.searchParams.get('tags') || 100), listCount = Number(url.searchParams.get('lists') || 20);
          await env.DB.batch([
            ...Array.from({ length: tagCount }, (_, i) => env.DB.prepare('INSERT INTO tags(id,name) VALUES(?,?)').bind('tag' + i, '既存タグ' + i)),
            ...Array.from({ length: listCount }, (_, i) => env.DB.prepare('INSERT INTO lists(id,name,description,created_at) VALUES(?,?,?,0)')
              .bind('list' + i, 'リスト' + i, '技術の記事')),
          ]);
          for (let offset = 0; offset < repeats; offset += 100) await env.DB.batch(Array.from({ length: Math.min(100, repeats - offset) }, (_, i) => {
            const id = 'item' + (offset + i);
            return env.DB.prepare(\`INSERT INTO items(id,url,canonical_url,kind,source,content_text,fetch_status,created_at,dedupe_key,image_urls)
              VALUES(?,?,?,?,'web',?,'done',0,?,?)\`).bind(id, 'https://example.com/' + id, 'https://example.com/' + id, vision ? 'x' : 'web', '日本語の本文です。'.repeat(1800),
                'https://example.com/' + id, vision ? JSON.stringify(Array.from({ length: 4 }, (_, j) => 'https://pbs.twimg.com/media/id' + j + '?format=png')) : null);
          }));
          snapshot = { settings: await env.DB.prepare('SELECT * FROM settings WHERE id=1').first(),
            item: await env.DB.prepare('SELECT * FROM items LIMIT 1').first(),
            tags: (await env.DB.prepare('SELECT id,name FROM tags ORDER BY name').all()).results,
            lists: (await env.DB.prepare('SELECT id,name,description FROM lists ORDER BY created_at,id').all()).results };
          return Response.json({ setup: true });
        }
        const encoded = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: '日本語の要約タイトルです',
          points: ['要点その一です', '要点その二です', '要点その三です'], summary: '日本語の要約本文です。'.repeat(20),
          tags: ['既存タグ1', '既存タグ2'], list_ids: ['list1', 'list2'] }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12000, completion_tokens: 900 } });
        let calls = 0, images = 0, done = 0, statements = 0;
        const imageBytes = new Uint8Array(200 * 1024); imageBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        const mockDB = { prepare(sql) {
          statements++;
          const statement = { bind() { return statement; },
            async first() { return sql.includes('FROM settings') ? snapshot.settings : sql === 'SELECT * FROM items WHERE id=?' ? snapshot.item : null; },
            async all() { return { results: sql.includes('FROM tags') ? snapshot.tags : snapshot.lists }; },
            async run() { return { meta: { changes: 1 } }; } };
          return statement;
        }, async batch(prepared) { return prepared.map(() => ({ meta: { changes: 1 }, results: [] })); } };
        const runtime = mode.endsWith('mockdb') ? { ...env, DB: mockDB } : env;
        for (let i = 0; i < repeats; i++) {
          let attempt = 0;
          const result = await processItem(runtime, 'item' + i, async url => {
            if (String(url).startsWith('https://pbs.twimg.com/')) { images++; return new Response(imageBytes); }
            calls++;
            if (mode.startsWith('deepseek') && attempt++ === 0) return Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 12000, completion_tokens: 10 } });
            return new Response(encoded, { headers: { 'Content-Type': 'application/json' } });
          });
          if (result === 'done') done++;
        }
        return Response.json({ kind, mode: 'processItem-' + mode, done, callsPerItem: calls / repeats, imagesPerItem: images / repeats, statementsPerItem: statements / repeats, tags: snapshot.tags.length, lists: snapshot.lists.length });
      }
      const paragraph = '<p>Readable article text with useful facts &amp; details.</p>';
      const payload = kind === 'pdf' ? '%PDF-1.7\\n' + 'x'.repeat(size - 20) : kind === 'excluded'
        ? '<head><script>' + 'const a=1;'.repeat(Math.floor((size - 200) / 10)) + '</script></head><p>Useful body.</p>'
        : '<head><title>CPU fixture</title></head><article>'
          + (kind === 'tiny' ? '<p>a</p>' : paragraph).repeat(Math.floor((size - 200) / (kind === 'tiny' ? 8 : paragraph.length))) + '</article>';
      const bytes = new TextEncoder().encode(payload);
      let readBytes = 0, textLength = 0;
      for (let i = 0; i < repeats; i++) {
        let offset = 0;
        const body = new ReadableStream({ pull(controller) {
          if (offset >= bytes.length) { controller.close(); return; }
          const end = Math.min(offset + 4096, bytes.length);
          controller.enqueue(bytes.subarray(offset, end)); readBytes += end - offset; offset = end;
        } }, { highWaterMark: 0 });
        const ai = mode === 'fallback' ? undefined : { async toMarkdown() {
          if (mode === 'markdown-failure') throw new Error('mock conversion failure');
          return { id: 'test', name: 'page.html', mimeType: 'text/html', format: 'markdown', tokens: 10000,
            data: '# Converted article\\n' + 'Useful article content. '.repeat(1400) };
        } };
        const result = await fetchWeb('https://example.com/article', async () => new Response(body, { headers: { 'Content-Type': kind === 'pdf' ? 'application/pdf' : 'text/html' } }), ai);
        textLength = result.text.length;
      }
      return Response.json({ kind, mode, inputBytes: bytes.length, readBytes: readBytes / repeats, textLength });
    } };
  ` }, bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['node:*'],
});
const mf = new Miniflare({ workers: [{ config: { name: 'content-bench',
  compatibilityDate: '2026-10-19', compatibilityFlags: ['nodejs_compat'],
  manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: bundled.outputFiles[0].text } } },
  env: { DB: { type: 'd1', name: 'bench-db' }, ...Object.fromEntries(Object.entries({ ENCRYPTION_KEY: btoa('b'.repeat(32)), CF_ACCOUNT_ID: 'mock-account', AI_GATEWAY_ID: 'mock-gateway', CF_AIG_TOKEN: 'mock-token' }).map(([name, value]) => [name, { type: 'text', value }])) },
} }], port: 0, telemetry: { enabled: false } });
try {
  await mf.ready;
  const db = await mf.getD1Database('DB');
  const migrations = await readD1Migrations(fileURLToPath(new URL('../migrations', import.meta.url)));
  for (const migration of migrations) await db.batch(migration.queries.map(sql => db.prepare(sql)));
  const processes = counters().filter(row => !previous.has(row.Id));
  if (processes.length !== 1) throw new Error('Cannot uniquely identify this benchmark workerd process.');
  const pid = processes[0].Id;
  const cpu = () => counters().find(row => row.Id === pid).CPU;
  const cases = [
    ...['fallback', 'markdown', 'markdown-failure'].flatMap(mode => ['dense', 'tiny', 'excluded'].flatMap(kind => [0, 1].map(size => ({ mode, kind, size })))),
    { mode: 'openai', kind: 'ai', size: 0 }, { mode: 'deepseek', kind: 'ai', size: 0 },
    { mode: 'openai', kind: 'ai', size: 1 },
    { mode: 'openai-mockdb', kind: 'ai', size: 0 }, { mode: 'deepseek-mockdb', kind: 'ai', size: 0 },
    { mode: 'openai-mockdb', kind: 'ai', size: 1 }, { mode: 'deepseek-mockdb', kind: 'ai', size: 1 },
    { mode: 'google-vision', kind: 'ai', size: 0 }, { mode: 'google-vision-mockdb', kind: 'ai', size: 0 },
    { mode: 'markdown', kind: 'pdf', size: 0 }, { mode: 'markdown', kind: 'pdf', size: 1 },
  ];
  const selection = process.argv[2];
  for (const { mode, kind, size } of cases.filter(row => !selection || row.kind === selection || row.mode === selection || row.mode.endsWith(selection))) {
    const repeats = mode.endsWith('mockdb') ? 1000 : 100;
    const query = `?kind=${kind}&size=${size}&mode=${mode}${kind === 'ai' && size ? '&tags=500&lists=100' : ''}`;
    const endpoint = 'http://localhost/bench' + query;
    if (kind === 'ai') await (await mf.dispatchFetch('http://localhost/setup' + query + '&repeats=5')).text();
    await (await mf.dispatchFetch(endpoint + '&repeats=5')).text(); // Warm parser/JIT.
    if (kind === 'ai') await (await mf.dispatchFetch('http://localhost/setup' + query + '&repeats=' + (mode.endsWith('mockdb') ? 1 : repeats))).text();
    const before = cpu();
    const started = performance.now();
    const result = await (await mf.dispatchFetch(endpoint + '&repeats=' + repeats)).json();
    const wallMs = performance.now() - started;
    const cpuMs = (cpu() - before) * 1000;
    if (kind === 'ai' && result.done !== repeats) throw new Error('AI benchmark did not finish every item: ' + JSON.stringify(result));
    console.log(JSON.stringify({ ...result, repeats, cpuMsPerItem: +(cpuMs / repeats).toFixed(3), wallMsPerItem: +(wallMs / repeats).toFixed(3) }));
  }
} finally { await mf.dispose(); }
