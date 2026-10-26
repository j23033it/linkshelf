// Isolated local workerd + D1; no persisted bindings, remote calls or AI.
// Measures the same Windows user+kernel process counters as bench-content.mjs.
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readD1Migrations } from '@cloudflare/vitest-plugin';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.platform !== 'win32') throw new Error('Windows process counters required.');
const counters = () => {
  const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command',
    '@(Get-Process -Name workerd -ErrorAction SilentlyContinue | Select-Object Id,CPU) | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true }).trim() || '[]');
  return Array.isArray(rows) ? rows : [rows];
};
const beforePids = new Set(counters().map(row => row.Id));
const token = randomBytes(32).toString('base64url');
const bundle = await build({ stdin: { resolveDir: root, contents: `
  import { app } from './src/server/index.ts';
  const token = ${JSON.stringify(token)};
  const rows = Array.from({length:20}, (_, i) => ({ id:'item'+i, kind:'web', title_summary:'Saved title', source_title:'Article',
    canonical_url:'https://example.com/'+i, content_text:[...'😀Saved data. '.repeat(2200)].slice(0,8000).join(''), body_length:28600, created_at:100, status:'done',
    tags:JSON.stringify(Array.from({length:20}, (_, n) => ({id:'tag'+n,name:'Saved tag '+n}))), lists:'[]' }));
  export default { async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/bench') return app.fetch(request, env, ctx);
    const mode = url.searchParams.get('mode'), name = url.searchParams.get('tool'), repeats = Number(url.searchParams.get('repeats'));
    let statements = 0;
    const db = mode === 'mock' ? { prepare(sql) {
      statements++;
      const stmt = { bind(){return stmt;}, async first(){return sql.includes('FROM api_tokens') ? {id:'bench',purpose:'mcp'} : rows[0];},
        async all(){return {results:rows};}, async run(){return {meta:{changes:1}};} };
      return stmt;
    } } : env.DB;
    for (let i = 0; i < repeats; i++) {
      const message = name === 'tools/list' ? {jsonrpc:'2.0',id:i,method:name} :
        {jsonrpc:'2.0',id:i,method:'tools/call',params:{name,arguments:name==='items_get'?{id:'item0',body_limit:8000}:{limit:20}}};
      const response = await app.fetch(new Request('http://localhost/mcp', {method:'POST',headers:{
        Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'
      }, body:JSON.stringify(message)}), {...env,DB:db},ctx);
      const body = await response.json();
      if (response.status !== 200 || body.error || body.result?.isError) throw new Error('Benchmark request failed: '+JSON.stringify(body));
    }
    return Response.json({tool:name,mode,repeats,statementsPerCall:mode==='mock'?statements/repeats:undefined});
  } };
` }, bundle: true, write: false, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], conditions: ['workerd', 'browser'], external: ['node:*'] });
const mf = new Miniflare({ workers: [{ config: { name: 'mcp-bench', compatibilityDate: '2026-10-19', compatibilityFlags: ['nodejs_compat'],
  manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } } },
  env: { DB: { type: 'd1', name: 'mcp-bench-db' }, APP_ORIGIN: { type: 'text', value: 'http://localhost' } },
} }], port: 0, telemetry: { enabled: false } });
try {
  await mf.ready;
  const db = await mf.getD1Database('DB');
  for (const migration of await readD1Migrations(fileURLToPath(new URL('../migrations', import.meta.url))))
    await db.batch(migration.queries.map(sql => db.prepare(sql)));
  await db.prepare("INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES('bench','Benchmark','mcp',?,0)")
    .bind(createHash('sha256').update(token).digest('base64')).run();
  for (let i = 0; i < 20; i++) await db.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,source_title,content_text,fetch_status,status)
    VALUES(?,?,?,'web','web',100,'Saved title',?,'done','done')`).bind('item' + i, 'https://example.com/' + i, 'https://example.com/' + i, '😀Saved data. '.repeat(2200)).run();
  for (let i = 0; i < 20; i++) await db.prepare('INSERT INTO tags(id,name) VALUES(?,?)').bind('tag' + i, 'Saved tag ' + i).run();
  await db.prepare('INSERT INTO item_tags(item_id,tag_id) SELECT items.id,tags.id FROM items CROSS JOIN tags').run();
  const processes = counters().filter(row => !beforePids.has(row.Id));
  if (processes.length !== 1) throw new Error('Cannot uniquely identify benchmark workerd.');
  const cpu = () => counters().find(row => row.Id === processes[0].Id).CPU;
  // Real HTTP smoke against an ephemeral local listener with a fixture token.
  const base = (await mf.ready).toString();
  for (const message of [
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'local-smoke',version:'1'}}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:2,method:'tools/list'},
    {jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'items_list',arguments:{limit:1}}},
  ]) {
    const response = await fetch(new URL('/mcp', base), {method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
      Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},body:JSON.stringify(message)});
    const body = response.status === 202 ? null : await response.json();
    if (![200,202].includes(response.status) || body?.error || body?.result?.isError) throw new Error('HTTP smoke failed');
    console.log(JSON.stringify({smoke:message.method,status:response.status,tools:body?.result?.tools?.length,items:body?.result?.content?JSON.parse(body.result.content[0].text).data.items.length:undefined}));
  }
  // Optional official SDK compatibility check from a temporary external install;
  // it never becomes a production/development dependency of this repository.
  if (process.env.MCP_SDK_ROOT) {
    const entry = name => pathToFileURL(join(process.env.MCP_SDK_ROOT, 'dist', 'esm', 'client', name + '.js')).href;
    const { Client } = await import(entry('index'));
    const { StreamableHTTPClientTransport } = await import(entry('streamableHttp'));
    const client = new Client({ name: 'linkshelf-local-smoke', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
      const listed = await client.listTools();
      const called = await client.callTool({ name: 'items_get', arguments: { id: 'item0', body_limit: 100 } });
      if (listed.tools.length !== 12 || called.isError) throw new Error('Official SDK smoke failed');
      console.log(JSON.stringify({smoke:'official-sdk-client',tools:listed.tools.length,bodyCharacters:[...JSON.parse(called.content[0].text).data.content_text].length}));
    } finally { await client.close(); }
  }
  for (const mode of ['mock', 'local-d1']) for (const tool of ['tools/list', 'items_list', 'items_get']) {
    const endpoint = `http://localhost/bench?mode=${mode}&tool=${tool}`;
    await db.prepare('DELETE FROM mcp_rate_limits').run();
    await (await mf.dispatchFetch(endpoint + '&repeats=5')).text();
    await db.prepare('DELETE FROM mcp_rate_limits').run();
    const repeats = mode === 'mock' ? 2000 : 50, before = cpu(), started = performance.now();
    const result = await (await mf.dispatchFetch(endpoint + '&repeats=' + repeats)).json();
    const wallMs = performance.now() - started, cpuMs = (cpu() - before) * 1000;
    console.log(JSON.stringify({...result,cpuMsPerCall:+(cpuMs/repeats).toFixed(3),wallMsPerCall:+(wallMs/repeats).toFixed(3)}));
  }
} finally { await mf.dispose(); }
