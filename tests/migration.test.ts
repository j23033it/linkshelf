import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { convertExport, htmlToText, importStatements, sourceTitle, splitStatements, sqlValue, verificationStatements, type ExportData } from '../migration/convert';
import { fetchItemContent, recoverFetching } from '../src/server/content';
import { requeuePending, consumeJobs } from '../src/server/jobs';
import { reserveUsage } from '../src/server/ai/store';
import { app } from '../src/server';
import { randomToken, sha256 } from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME } from '../src/server/auth/session';
import type { Bindings } from '../src/server/types';
import type { Fetcher } from '../src/server/content/http';
import { delivery, mockQueue } from './queue-mock';
import { FX_COOLDOWN_SECONDS } from '../src/server/content/x-cooldown';
import { MIGRATION_X_INTERVAL_SECONDS } from '../src/server/jobs';
import { dedupeKey } from '../src/shared/url';

const jobs = mockQueue(), origin = 'http://localhost:5173';
const bindings: Bindings = { ...env, JOBS: jobs, AI: undefined, RP_ID: 'localhost', APP_ORIGIN: origin,
  SETUP_SECRET: '', ENCRYPTION_KEY: '', CF_ACCOUNT_ID: 'fixture', AI_GATEWAY_ID: 'fixture', CF_AIG_TOKEN: 'fixture' };
const fixture = (): ExportData => ({
  tags: [{ id: 't1', name: "Example's tag; --" }, { id: 't2', name: 'Unused tag' }],
  lists: [{ id: 'l1', name: 'Cloudflare', icon: 'x' }], memberships: [{ listId: 'l1', bookmarkId: 'b1' }],
  bookmarks: [
    { id: 'b1', createdAt: '2026-01-02T00:00:00Z', title: 'Fallback', tags: [{ id: 't1' }],
      content: { type: 'link', url: 'https://twitter.com/example/status/123?s=20', title: "A'; DELETE FROM items; --", author: 'Fictional author', description: 'Backup body' } },
    { id: 'b2', createdAt: '2026-01-01T00:00:00Z', tags: [], content: { type: 'link', url: 'https://x.com/i/status/123', description: 'Earlier body' } },
    { id: 'b3', createdAt: '2026-01-03T00:00:00Z', title: 'Web title', tags: [],
      content: { type: 'link', url: 'https://example.com/article?utm_source=fixture&key=1#section', htmlContent: '<h1>Heading</h1><p>Body &amp; details</p><script>never()</script>' } },
    { id: 'b4', tags: [], content: { type: 'text', text: 'Excluded fictional text' } },
  ],
});
async function seed(data = fixture()) {
  const converted = convertExport(data);
  for (const sql of importStatements(converted)) await env.DB.prepare(sql).run();
  return converted;
}
async function session() {
  const token = randomToken(), now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
    .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME).run();
  return `${SESSION_COOKIE}=${token}`;
}
async function request(cookie?: string, requestOrigin: string | null = origin, body: unknown = { limit: 25 }) {
  return app.request(`${origin}/api/settings/ai/migration/requeue`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(requestOrigin ? { Origin: requestOrigin } : {}) },
    body: JSON.stringify(body) }, bindings);
}
describe('offline karakeep conversion and import queue admission', () => {
  beforeEach(async () => {
    jobs.send.mockClear(); jobs.sendBatch.mockClear();
    await env.DB.prepare('UPDATE settings SET migration_requeued_at=NULL').run();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external calls'));
  });
  afterEach(() => vi.restoreAllMocks());
  it('shares URL normalization, excludes text, keeps earliest date and unions duplicate tags', () => {
    const result = convertExport(fixture());
    expect(result.stats).toMatchObject({ links: 3, excluded_text: 1, duplicates: 1, imported: 2, x: 1, web: 1, tags: 2, list_memberships: 1, with_body: 2, fetch_pending: 1 });
    expect(result.items[0]).toMatchObject({ canonicalUrl: 'https://x.com/i/status/123', createdAt: Date.parse('2026-01-01T00:00:00Z'), text: 'Earlier body' });
    expect([...result.items[0].tagNames]).toEqual(["Example's tag; --"]);
    expect(result.items[1]).toMatchObject({ canonicalUrl: 'https://example.com/article?key=1', kind: 'web', title: 'Web title', fetchStatus: 'done' });
    expect(sourceTitle({ title: '  First  ' }, { title: 'Second' })).toBe('First');
    expect(sourceTitle({ title: ' ' }, { title: 'Second' })).toBe('Second');
  });
  it('extracts inert HTML as text, decodes entities and handles malformed markup and deep trees', () => {
    expect(htmlToText('<head><title>Ignore</title></head><p title="a > b">Hello &amp; world<br>Next</p><script>bad()</script><style>bad</style><template>bad</template><img src="https://example.com/x">')).toBe('Hello & world\nNext');
    expect(htmlToText('<p>One<p>Two<!-- hidden -->')).toBe('One\n\nTwo');
    expect(htmlToText('<div>'.repeat(2000) + 'Body' + '</div>'.repeat(2000))).toBe('Body');
    expect(htmlToText('<p>' + '字'.repeat(40_000))).toHaveLength(30_000);
  });
  it('escapes SQL injection and reruns without resetting processed rows or creating duplicate associations', async () => {
    const data = fixture(); data.bookmarks = data.bookmarks.filter(b => b.id !== 'b2');
    const converted = await seed(data);
    const id = converted.items[0].id;
    expect(sqlValue("a'; SELECT 1; --")).toBe("'a''; SELECT 1; --'");
    await env.DB.prepare("UPDATE items SET status='done',ai_runs=1,content_text='Replacement' WHERE id=?").bind(id).run();
    await seed(data);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(2);
    expect(await env.DB.prepare('SELECT source_title,status,ai_runs,content_text FROM items WHERE id=?').bind(id).first())
      .toEqual({ source_title: "A'; DELETE FROM items; --", status: 'done', ai_runs: 1, content_text: 'Replacement' });
    for (const sql of verificationStatements(converted)) {
      const result = await env.DB.prepare(sql).first<{ mismatches?: number; duplicate_urls?: number }>();
      expect(result?.mismatches ?? result?.duplicate_urls ?? 0).toBe(0);
    }
    expect(await env.DB.prepare('SELECT COUNT(*) FROM item_tags').first('COUNT(*)')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM list_items').first('COUNT(*)')).toBe(1);
  });
  it('writes dedupe_key and canonical X post IDs in the generated import SQL', async () => {
    const converted = await seed();
    const statements = importStatements(converted);
    expect(statements.some(sql => sql.includes('dedupe_key'))).toBe(true);
    expect(statements.some(sql => sql.startsWith('INSERT OR IGNORE INTO item_posts'))).toBe(true);
    for (const item of converted.items) {
      expect(await env.DB.prepare('SELECT dedupe_key FROM items WHERE id=?').bind(item.id).first('dedupe_key'))
        .toBe(dedupeKey(item.canonicalUrl));
    }
    const x = converted.items.find(item => item.kind === 'x')!;
    expect((await env.DB.prepare('SELECT post_id,item_id FROM item_posts WHERE item_id=?').bind(x.id).all()).results)
      .toEqual([{ post_id: '123', item_id: x.id }]);
  });
  it('bounds SQL batches and refuses oversized statements and invalid input before writing', () => {
    expect(splitStatements(Array.from({ length: 81 }, () => 'SELECT 1;'))).toHaveLength(3);
    expect(() => splitStatements(["SELECT '" + '字'.repeat(40_000) + "';"])).toThrow('sql_statement_too_large');
    const data = fixture(); (data.bookmarks[0].content as Record<string, unknown>).url = 'javascript:alert(1)';
    expect(() => convertExport(data)).toThrow('invalid_export_url');
    expect(() => sqlValue('\0')).toThrow('invalid_sql_nul');
  });
  it('rejects duplicate export list names and stops before any writes when the DB has namesakes', async () => {
    const data = fixture();
    data.lists.push({ id: 'another', name: 'Cloudflare' });
    expect(() => convertExport(data)).toThrow('duplicate_export_list_name');
    await env.DB.batch(['a', 'b'].map(id => env.DB.prepare(`INSERT INTO lists(id,name,icon,description,created_at) VALUES(?,'Cloudflare','☁️','Cloudflare の製品・運用に関するもの',0)`).bind(id)));
    await expect(seed()).rejects.toThrow();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM items').first('n')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM tags').first('n')).toBe(0);
  });
  it('reuses a unique existing list ID and detects settings and membership split across namesakes', async () => {
    await env.DB.prepare(`INSERT INTO lists(id,name,icon,description,created_at) VALUES('existing','Cloudflare','☁️','Cloudflare の製品・運用に関するもの',0)`).run();
    const data = await seed();
    expect(await env.DB.prepare('SELECT list_id FROM list_items').first('list_id')).toBe('existing');
    const mismatches = async () => {
      let n = 0;
      for (const sql of verificationStatements(data)) n += Number((await env.DB.prepare(sql).first<{ mismatches?: number }>())?.mismatches ?? 0);
      return n;
    };
    expect(await mismatches()).toBe(0);
    await env.DB.prepare(`INSERT INTO lists(id,name,icon,description,created_at) VALUES('wrong','Cloudflare','📁','Different settings',0)`).run();
    await env.DB.prepare(`UPDATE list_items SET list_id='wrong' WHERE list_id='existing'`).run();
    // The original bug accepted settings from 'existing' and membership from 'wrong'.
    expect(await mismatches()).toBe(2);
  });
  it('keeps new items out of Cron until all import files have finished', async () => {
    const data = convertExport(fixture()), statements = importStatements(data);
    for (const sql of statements.slice(0, -1)) await env.DB.prepare(sql).run();
    expect(await requeuePending(bindings)).toBe(0);
    await env.DB.prepare(statements.at(-1)!).run();
    expect(await requeuePending(bindings)).toBe(1); // X fetch; web AI is unconfigured.
    expect(fetch).not.toHaveBeenCalled();
  });
  it('keeps X backup across three fetch failures, then hands it to AI without any real network call', async () => {
    const data = await seed(), id = data.items.find(item => item.kind === 'x')!.id;
    const failing = vi.fn<Fetcher>().mockRejectedValue(new Error('Simulated outage'));
    expect(await fetchItemContent(env.DB, id, failing)).toBe('retry');
    expect(await fetchItemContent(env.DB, id, failing)).toBe('retry');
    expect(await fetchItemContent(env.DB, id, failing)).toBe('done');
    expect(await env.DB.prepare('SELECT content_text,fetch_status,fetch_attempts,fetch_error FROM items WHERE id=?').bind(id).first())
      .toEqual({ content_text: 'Earlier body', fetch_status: 'done', fetch_attempts: 3, fetch_error: 'karakeep_description_fallback' });
    await consumeJobs(delivery({ type: 'ai', itemId: id }).batch, bindings, failing);
    expect(await env.DB.prepare('SELECT ai_runs FROM items WHERE id=?').bind(id).first('ai_runs')).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('replaces imported X backup on a successful retrieval and recovers a final interrupted attempt', async () => {
    const data = await seed(), id = data.items.find(item => item.kind === 'x')!.id;
    const success = vi.fn<Fetcher>().mockImplementation(async () => Response.json({ code: 200, thread: [], status: { id: '123', text: 'Fresh fetched body', author: { id: '2', name: 'Fixture', screen_name: 'example' } } }));
    expect(await fetchItemContent(env.DB, id, success)).toBe('done');
    expect(await env.DB.prepare('SELECT content_text FROM items WHERE id=?').bind(id).first('content_text')).toBe('Fresh fetched body');
    await env.DB.prepare("UPDATE items SET fetch_status='fetching',fetch_attempts=3,fetch_attempted_at=0 WHERE id=?").bind(id).run();
    await recoverFetching(env.DB);
    expect(await env.DB.prepare('SELECT fetch_status FROM items WHERE id=?').bind(id).first('fetch_status')).toBe('done');
  });
  it('requires session and Origin, bounds requests, atomically rate limits all sessions and preserves stops', async () => {
    await seed(); const cookie = await session(), second = await session();
    expect((await request()).status).toBe(401);
    expect((await request(cookie, 'https://evil.example')).status).toBe(403);
    expect((await request(cookie, null)).status).toBe(403);
    for (const limit of [0, 26, 1.5, '25', null]) expect((await request(cookie, origin, { limit })).status).toBe(400);
    await env.DB.prepare("UPDATE settings SET ai_paused=1,ai_pause_reason='gateway_429'").run();
    const responses = await Promise.all([request(cookie), request(second)]);
    expect(responses.map(r => r.status).sort()).toEqual([202, 429]);
    expect(jobs.sendBatch).toHaveBeenCalledOnce();
    expect(jobs.sendBatch.mock.calls[0][0]).toHaveLength(1); // X fetch only, AI unconfigured.
    expect(await env.DB.prepare('SELECT ai_pause_reason FROM settings').first('ai_pause_reason')).toBe('gateway_429');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('admits only first imported AI reservation past zero cost/daily gates, never past a 429 stop', async () => {
    const data = await seed(), id = data.items.find(item => item.kind === 'web')!.id;
    await env.DB.prepare("UPDATE settings SET daily_limit=0,cost_limit_1h=0,cost_limit_24h=0,ai_paused=1,ai_pause_reason='gateway_429'").run();
    const reservation = { id: 'r1', operationId: 'o1', itemId: id, provider: 'openai' as const, model: 'gpt-6-luna', input: 100, output: 100, cost: 0.1, version: 0, purpose: 'summary' as const };
    expect(await reserveUsage(env.DB, reservation)).toBe(false);
    await env.DB.prepare("UPDATE settings SET ai_pause_reason='cost_limit'").run();
    expect(await reserveUsage(env.DB, reservation)).toBe(true);
    expect(await env.DB.prepare("SELECT exempt_limits FROM ai_usage WHERE id='r1'").first('exempt_limits')).toBe(1);
    await env.DB.prepare("UPDATE items SET status='pending',ai_claim_id=NULL WHERE id=?").bind(id).run();
    expect(await reserveUsage(env.DB, { ...reservation, id: 'r2', operationId: 'o2' })).toBe(false);
    expect(await requeuePending(bindings, Number.NaN)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('selects at most 25 imported jobs and never selects unrelated saves or reenqueues fresh messages', async () => {
    const data = fixture(); data.bookmarks = Array.from({ length: 40 }, (_, i) => ({ id: `b${i}`, createdAt: '2026-01-01T00:00:00Z', tags: [],
      content: { type: 'link', url: `https://x.com/i/status/${i + 1}` } }));
    data.memberships = [];
    await seed(data);
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('unrelated','https://example.com/','https://example.com/','web','web',0)").run();
    const cookie = await session();
    expect(await (await request(cookie)).json()).toMatchObject({ enqueued: 25 });
    const sent = [...jobs.sendBatch.mock.calls[0][0]];
    expect(sent.map(message => message.delaySeconds)).toEqual(Array.from({ length: 25 }, (_, i) => i * MIGRATION_X_INTERVAL_SECONDS));
    await env.DB.prepare('UPDATE settings SET migration_requeued_at=0').run();
    expect(await (await request(cookie)).json()).toMatchObject({ enqueued: 15 });
    await env.DB.prepare('UPDATE settings SET migration_requeued_at=0').run();
    expect(await (await request(cookie)).json()).toMatchObject({ enqueued: 0 });
    expect(await env.DB.prepare("SELECT job_enqueued_at FROM items WHERE id='unrelated'").first('job_enqueued_at')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('spaces only imported X fetches in mixed Cron batches, leaving web and AI jobs undelayed', async () => {
    await seed();
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('web-fetch','https://example.com/new','https://example.com/new','web','web',0)").run();
    await env.DB.prepare("UPDATE settings SET ai_provider='openai',ai_model='gpt-6-luna',ai_api_key_encrypted='fixture'").run();
    expect(await requeuePending(bindings)).toBe(3);
    const sent = [...jobs.sendBatch.mock.calls[0][0]];
    expect(sent.filter(message => message.body.type === 'ai' || message.body.itemId === 'web-fetch')
      .every(message => message.delaySeconds === undefined)).toBe(true);
    expect(sent.filter(message => message.delaySeconds !== undefined).map(message => message.delaySeconds)).toEqual([0]);
  });
  it.each([429, 503])('shares an Fx %i cooldown across X jobs, preserves attempts and backup, and resumes after expiry', async status => {
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now);
    const data = await seed(), id = data.items.find(item => item.kind === 'x')!.id;
    await env.DB.prepare("INSERT INTO items(id,url,canonical_url,kind,source,created_at) VALUES('normal-x','https://x.com/i/status/456','https://x.com/i/status/456','x','web',0)").run();
    const blocked = vi.fn<Fetcher>().mockImplementation(async () => new Response('', { status }));
    await env.DB.prepare('UPDATE items SET job_enqueued_at=? WHERE id=?').bind(now, id).run();
    const first = delivery({ type: 'fetch', itemId: id });
    await consumeJobs(first.batch, bindings, blocked);
    expect(first.message.retry).toHaveBeenCalledWith({ delaySeconds: FX_COOLDOWN_SECONDS });
    expect(blocked).toHaveBeenCalledTimes(1); // No fallback after upstream backpressure.
    expect(await env.DB.prepare('SELECT fx_cooldown_until FROM settings').first('fx_cooldown_until')).toBe(now + FX_COOLDOWN_SECONDS * 1000);
    expect(await env.DB.prepare('SELECT fetch_attempts,content_text,fetch_error FROM items WHERE id=?').bind(id).first())
      .toEqual({ fetch_attempts: 0, content_text: 'Earlier body', fetch_error: 'fx_cooldown' });
    vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
    const last = delivery({ type: 'fetch', itemId: id }, 3);
    await consumeJobs(last.batch, bindings, blocked);
    expect(last.message.retry).toHaveBeenCalledWith({ delaySeconds: FX_COOLDOWN_SECONDS - 1 });
    expect(await env.DB.prepare('SELECT job_enqueued_at FROM items WHERE id=?').bind(id).first('job_enqueued_at')).toBeNull();
    expect(await fetchItemContent(env.DB, 'normal-x', blocked)).toEqual({ retryAfterSeconds: FX_COOLDOWN_SECONDS - 1 });
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(await requeuePending(bindings)).toBe(0); // Cron also observes the shared stop.
    // Web retrieval still runs while X is stopped.
    await env.DB.prepare("UPDATE items SET fetch_status='pending' WHERE kind='web'").run();
    const web = vi.fn<Fetcher>().mockResolvedValue(new Response('<p>Fixture web body</p>', { headers: { 'Content-Type': 'text/html' } }));
    expect(await fetchItemContent(env.DB, data.items.find(item => item.kind === 'web')!.id, web)).toBe('done');
    expect(web).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, 'now').mockReturnValue(now + FX_COOLDOWN_SECONDS * 1000);
    expect(await requeuePending(bindings)).toBe(2);
    const success = vi.fn<Fetcher>().mockImplementation(async () => Response.json({ code: 200, thread: [], status: {
      id: '123', text: 'Resumed fixture body', author: { id: '2', name: 'Fixture', screen_name: 'example' },
    } }));
    expect(await fetchItemContent(env.DB, id, success)).toBe('done');
    expect(success).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare('SELECT fetch_attempts FROM items WHERE id=?').bind(id).first('fetch_attempts')).toBe(1);
  });
  it.each(['thread', 'ancestor'])('propagates an Fx %s cooldown without more X calls', async phase => {
    const data = await seed(), id = data.items.find(item => item.kind === 'x')!.id;
    const post = { id: '123', text: 'Fixture body', author: { id: '2', name: 'Fixture', screen_name: 'example' },
      ...(phase === 'ancestor' ? { replying_to: { status: '122', screen_name: 'example' } } : {}) };
    const calls = vi.fn<Fetcher>().mockResolvedValueOnce(Response.json({ code: 200, status: post }));
    if (phase === 'ancestor') calls.mockResolvedValueOnce(Response.json({ code: 200, status: post, thread: [] }));
    calls.mockResolvedValueOnce(new Response('', { status: 429 }));
    expect(await fetchItemContent(env.DB, id, calls)).toEqual({ retryAfterSeconds: FX_COOLDOWN_SECONDS });
    expect(calls).toHaveBeenCalledTimes(phase === 'thread' ? 2 : 3);
    expect(await env.DB.prepare('SELECT fetch_attempts FROM items WHERE id=?').bind(id).first('fetch_attempts')).toBe(0);
  });
  it.each(['read', 'write'])('defers X without fallback or spending attempts when the cooldown %s fails', async phase => {
    const data = await seed(), id = data.items.find(item => item.kind === 'x')!.id;
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => {
      if (sql.startsWith(phase === 'read' ? 'SELECT fx_cooldown_until' : 'UPDATE settings SET fx_cooldown_until')) throw new Error('Simulated DB outage');
      return prepare(sql);
    });
    const calls = vi.fn<Fetcher>().mockImplementation(async () => new Response('', { status: 429 }));
    expect(await fetchItemContent(env.DB, id, calls)).toEqual({ retryAfterSeconds: FX_COOLDOWN_SECONDS });
    expect(calls).toHaveBeenCalledTimes(phase === 'read' ? 0 : 1);
    expect(await env.DB.prepare('SELECT fetch_attempts FROM items WHERE id=?').bind(id).first('fetch_attempts')).toBe(0);
  });
});
