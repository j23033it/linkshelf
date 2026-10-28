import { execFileSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planItemCleanup, planTagCleanup, preflightStatements, renderCleanupSql, type AliasRow, type ItemRow, type PostMember } from './cleanup-plan.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const dataRoot = fileURLToPath(new URL('./data/', import.meta.url));
const wrangler = path.join(root, 'node_modules/wrangler/bin/wrangler.js');
const config = path.join(root, 'wrangler.jsonc');

const READ_SQL = `SELECT id,name,name_key FROM tags ORDER BY id;
SELECT alias_key,tag_id FROM tag_aliases ORDER BY alias_key;
SELECT tag_id,COUNT(*) AS n FROM item_tags GROUP BY tag_id;
SELECT id,dedupe_key,status,created_at,canonical_url,favorited_at,read_at,tags_manual,lists_manual,ai_claim_id,fetch_status,error
  FROM items WHERE dedupe_key IS NOT NULL AND dedupe_key IN (
    SELECT dedupe_key FROM items WHERE dedupe_key IS NOT NULL GROUP BY dedupe_key HAVING COUNT(*)>1)
  ORDER BY dedupe_key,created_at,id;
SELECT post_id,item_id FROM item_posts WHERE post_id IN (
  SELECT post_id FROM item_posts GROUP BY post_id HAVING COUNT(DISTINCT item_id)>1) ORDER BY post_id,item_id;
SELECT id,dedupe_key,status,created_at,canonical_url,favorited_at,read_at,tags_manual,lists_manual,ai_claim_id,fetch_status,error
  FROM items WHERE id IN (
    SELECT item_id FROM item_posts WHERE post_id IN (
      SELECT post_id FROM item_posts GROUP BY post_id HAVING COUNT(DISTINCT item_id)>1)) ORDER BY id;`;

type StatementResult = { success: boolean; results: Record<string, unknown>[] };

// Wrangler echoes SQL and values in its errors. Keep only the shape of the
// first stderr line so failures stay diagnosable without leaking data.
const redact = (line: string) => line
  .replace(/'(?:[^']|'')*'/g, "'<redacted>'")
  .replace(/"(?:[^"]|"")*"/g, '"<redacted>"');

function firstLine(value: string | Buffer | undefined): string {
  const stderr = typeof value === 'string' ? value : value?.toString('utf8') ?? '';
  return stderr.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
}

class WranglerError extends Error {
  exitCode: number | null;
  stderrLine: string;
  constructor(exitCode: number | null, stderrLine: string) {
    super('wrangler_failed');
    this.name = 'WranglerError';
    this.exitCode = exitCode;
    this.stderrLine = stderrLine;
  }
}

function run(args: string[], json: boolean): Record<string, unknown>[] | null {
  let output: string;
  try {
    output = execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'DB', '--config', config, ...args,
      ...(json ? ['--json'] : [])], { cwd: root, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    const failure = error as { status?: number | null; stderr?: string | Buffer };
    throw new WranglerError(typeof failure.status === 'number' ? failure.status : null,
      redact(firstLine(failure.stderr)).slice(0, 300));
  }
  if (!json) return null;
  try {
    return JSON.parse(output.slice(output.indexOf('['))) as unknown as Record<string, unknown>[];
  } catch {
    // The parser message can quote the output, which contains row data.
    throw new Error('cleanup_read_invalid_json');
  }
}

const text = (value: unknown) => typeof value === 'string' ? value : '';
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) ? value : Number(value);

async function main() {
  const args = process.argv.slice(2), known = new Set(['--local', '--remote', '--apply']);
  const remote = args.includes('--remote'), local = args.includes('--local');
  if (local === remote || args.some(arg => !known.has(arg))) throw new Error('invalid_arguments');
  const apply = args.includes('--apply'), mode = remote ? '--remote' : '--local';

  const raw = (run([mode, '--command', READ_SQL], true) ?? []) as StatementResult[];
  if (raw.length !== 6 || raw.some(statement => !statement.success)) throw new Error('cleanup_read_failed');
  const [tagRows, aliasRows, countRows, keyItemRows, postMemberRows, postItemRows] = raw.map(statement => statement.results);

  const tags = tagRows.map(row => ({ id: text(row.id), name: text(row.name), name_key: row.name_key === null ? null : text(row.name_key) }));
  const aliases: AliasRow[] = aliasRows.map(row => ({ alias_key: text(row.alias_key), tag_id: text(row.tag_id) }));
  const counts = new Map(countRows.map(row => [text(row.tag_id), integer(row.n)]));
  const items = (rows: Record<string, unknown>[]): ItemRow[] => rows.map(row => ({
    id: text(row.id), dedupe_key: row.dedupe_key === null ? null : text(row.dedupe_key), status: text(row.status),
    created_at: integer(row.created_at), canonical_url: text(row.canonical_url),
    favorited_at: row.favorited_at === null ? null : integer(row.favorited_at),
    read_at: row.read_at === null ? null : integer(row.read_at),
    tags_manual: integer(row.tags_manual), lists_manual: integer(row.lists_manual),
    ai_claim_id: row.ai_claim_id === null ? null : text(row.ai_claim_id),
    fetch_status: text(row.fetch_status), error: row.error === null ? null : text(row.error),
  }));
  const postMembers: PostMember[] = postMemberRows.map(row => ({ post_id: text(row.post_id), item_id: text(row.item_id) }));
  const tagPlan = planTagCleanup(tags, aliases, counts);
  const itemPlan = planItemCleanup(items(keyItemRows), postMembers, items(postItemRows), Date.now());
  const statements = [...tagPlan.statements, ...itemPlan.statements];
  const summary = { statements: statements.length, tags: tagPlan.stats, items: itemPlan.stats };

  if (!apply) {
    console.log(JSON.stringify({ dry_run: true, ...summary }, null, 2));
    return;
  }
  if (!statements.length) {
    console.log(JSON.stringify({ dry_run: false, ...summary }, null, 2));
    return;
  }
  // One file means one D1 transaction. The file lives under git-ignored
  // migration/data and is removed even when wrangler fails. The preflight runs
  // first and aborts the whole file when the snapshot changed after the read.
  const preflight = preflightStatements({ tags, aliases, items: itemPlan.touched });
  const file = path.join(dataRoot, `cleanup-existing-${Date.now()}.sql`);
  await writeFile(file, renderCleanupSql([...preflight, ...statements]), { flag: 'wx' });
  try {
    run([mode, '--file', file], false);
  } finally {
    await rm(file, { force: true });
  }
  console.log(JSON.stringify({ dry_run: false, ...summary }, null, 2));
}

const direct = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  main().catch((error: unknown) => {
    // Never print SQL or row data: both can contain private tag names/URLs.
    if (error instanceof WranglerError && error.stderrLine.includes('snapshot_ok')) {
      console.error('cleanup_failed: snapshot_changed; re-run migration/cleanup-existing.ts (nothing was changed)');
    } else if (error instanceof WranglerError) {
      console.error(`cleanup_failed: ${error.name} ${error.message} exit=${error.exitCode ?? 'none'} stderr=${error.stderrLine || '(empty)'}`);
    } else {
      // Only our own short snake_case codes are safe to echo; library messages
      // can quote the command line or output.
      const message = error instanceof Error && /^[a-z_]+$/.test(error.message) ? ` ${error.message}` : '';
      console.error(`cleanup_failed: ${error instanceof Error ? error.name : typeof error}${message}`);
    }
    process.exitCode = 1;
  });
}
