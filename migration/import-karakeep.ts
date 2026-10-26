import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertExport, importStatements, splitStatements, verificationStatements, type ExportData } from './convert.ts';

const dataRoot = fileURLToPath(new URL('./data/', import.meta.url));
async function main() {
  const args = process.argv.slice(2);
  if (!args[0] || !((args.length === 2 && args[1] === '--dry-run') || (args.length === 3 && args[1] === '--out')))
    throw new Error('usage: node migration/import-karakeep.ts DIRECTORY --dry-run | --out migration/data/NEW_DIRECTORY');
  const input = await realpath(args[0]);
  if (!(await stat(input)).isDirectory()) throw new Error('input_must_be_extracted_directory');
  const candidates = [input, path.join(input, 'data'), path.join(input, 'karakeep-export/data')];
  let directory: string | undefined;
  for (const candidate of candidates) {
    if (await stat(path.join(candidate, 'bookmarks.json')).then(s => s.isFile(), () => false)) { directory = candidate; break; }
  }
  if (!directory) throw new Error('export_data_not_found');
  const names = { bookmarks: 'bookmarks.json', tags: 'tags.json', lists: 'lists.json', memberships: 'list_bookmarks.json' };
  const data = {} as ExportData;
  for (const key of Object.keys(names) as (keyof ExportData)[]) {
    const file = path.join(directory, names[key]);
    if ((await stat(file)).size > 64 * 1024 * 1024) throw new Error('export_json_too_large');
    let value: unknown;
    try { value = JSON.parse(await readFile(file, 'utf8')); } catch { throw new Error('invalid_export_json'); }
    if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('invalid_export_array');
    data[key] = value;
  }
  const converted = convertExport(data);
  console.log(JSON.stringify(converted.stats, null, 2));
  if (args.includes('--dry-run')) return;
  const outIndex = args.indexOf('--out');
  if (outIndex < 0 || !args[outIndex + 1]) throw new Error('output_directory_required');
  // Resolve the existing parent before creating anything: output may contain private data.
  const output = path.resolve(args[outIndex + 1]);
  const parent = await realpath(path.dirname(output)), root = await realpath(dataRoot);
  const relative = path.relative(root, parent);
  if (relative.startsWith('..') || path.isAbsolute(relative) || output === root) throw new Error('output_must_be_under_migration_data');
  const files = splitStatements(importStatements(converted));
  const verification = splitStatements(verificationStatements(converted));
  await mkdir(output); // Refuse an existing directory; never leave stale numbered files.
  for (const [index, sql] of files.entries()) await writeFile(path.join(output, `import-${String(index + 1).padStart(3, '0')}.sql`), sql, { flag: 'wx' });
  for (const [index, sql] of verification.entries()) await writeFile(path.join(output, `verify-${String(index + 1).padStart(3, '0')}.sql`), sql, { flag: 'wx' });
  await writeFile(path.join(output, 'stats.json'), JSON.stringify(converted.stats, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ import_files: files.length, verification_files: verification.length, statements: importStatements(converted).length }));
}
main().catch(error => {
  // Never print parser/URL/SQL exceptions that can include exported private content.
  const message = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'import_failed_check_input_and_arguments';
  console.error(message); process.exitCode = 1;
});
