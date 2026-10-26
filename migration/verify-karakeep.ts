import { readdir, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Read-only verification, local by default. --remote is reserved for the parent
// after explicit production approval; this tool never executes import SQL.
try {
  const args = process.argv.slice(2);
  if (!args[0] || args.slice(1).some(arg => arg !== '--remote') || args.length > 2) throw new Error('invalid_arguments');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dir = path.resolve(args[0]);
  const stats = JSON.parse(await readFile(path.join(dir, 'stats.json'), 'utf8'));
  const files = (await readdir(dir)).filter(name => /^verify-\d+\.sql$/.test(name)).sort();
  if (!files.length) throw new Error('verification_files_missing');
  let mismatches = 0, checked = 0;
  const summaries: unknown[] = [];
  for (const file of files) {
    // --remote with --file goes through D1 import and returns no rows, so pass the SQL inline.
    const sql = await readFile(path.join(dir, file), 'utf8');
    const output = execFileSync(process.execPath, [path.join(root, 'node_modules/wrangler/bin/wrangler.js'), 'd1', 'execute', 'DB',
      '--config', path.join(root, 'wrangler.jsonc'), args.includes('--remote') ? '--remote' : '--local', '--command', sql, '--json'],
    { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    const result = JSON.parse(output.slice(output.indexOf('[')));
    for (const statement of result) {
      if (!statement.success) throw new Error('verification_query_failed');
      for (const row of statement.results) {
        mismatches += Number(row.mismatches ?? row.duplicate_urls ?? 0) + Number(row.staged_items ?? 0);
        checked += Number(row.checked_items ?? 0);
        if (!('mismatches' in row)) summaries.push(row);
      }
    }
  }
  if (checked !== stats.imported) throw new Error('verification_item_count_mismatch');
  console.log(JSON.stringify({ expected_items: stats.imported, checked_items: checked, mismatches, summaries }, null, 2));
  if (mismatches) process.exitCode = 1;
} catch {
  console.error('verification_failed: check arguments, generated files, migrations, and D1; private SQL/errors are suppressed');
  process.exitCode = 1;
}
