// Windows-only local workerd CPU benchmark. No Wrangler, bindings or network fetches.
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
    const sizes = [512 * 1024, 1024 * 1024 - 100];
    export default { async fetch(request) {
      const url = new URL(request.url), size = sizes[Number(url.searchParams.get('size')) || 0];
      const kind = url.searchParams.get('kind') || 'dense';
      const repeats = Number(url.searchParams.get('repeats') || 1);
      const paragraph = '<p>Readable article text with useful facts &amp; details.</p>';
      const payload = kind === 'excluded'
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
        const result = await fetchWeb('https://example.com/article', async () => new Response(body, { headers: { 'Content-Type': 'text/html' } }));
        textLength = result.text.length;
      }
      return Response.json({ kind, inputBytes: bytes.length, readBytes: readBytes / repeats, textLength });
    } };
  ` }, bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['node:*'],
});
const mf = new Miniflare({ workers: [{ config: { name: 'content-bench',
  compatibilityDate: '2026-10-19', compatibilityFlags: ['nodejs_compat'],
  manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: bundled.outputFiles[0].text } } },
} }], port: 0, telemetry: { enabled: false } });
try {
  await mf.ready;
  const processes = counters().filter(row => !previous.has(row.Id));
  if (processes.length !== 1) throw new Error('Cannot uniquely identify this benchmark workerd process.');
  const pid = processes[0].Id;
  const cpu = () => counters().find(row => row.Id === pid).CPU;
  const repeats = 100;
  for (const kind of ['dense', 'tiny', 'excluded']) for (const size of [0, 1]) {
    const endpoint = `http://localhost/bench?kind=${kind}&size=${size}`;
    await (await mf.dispatchFetch(endpoint + '&repeats=5')).text(); // Warm parser/JIT.
    const before = cpu();
    const started = performance.now();
    const result = await (await mf.dispatchFetch(endpoint + '&repeats=' + repeats)).json();
    const wallMs = performance.now() - started;
    const cpuMs = (cpu() - before) * 1000;
    console.log(JSON.stringify({ ...result, repeats, cpuMsPerExtraction: +(cpuMs / repeats).toFixed(3), wallMsPerExtraction: +(wallMs / repeats).toFixed(3) }));
  }
} finally { await mf.dispose(); }
