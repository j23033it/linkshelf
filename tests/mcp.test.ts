import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/server';
import { randomToken, sha256 } from '../src/server/crypto';
import { mcpTools, MCP_VERSIONS } from '../src/server/mcp';
import { mockQueue } from './queue-mock';
import { saveSummary } from '../src/server/ai/process';
import { dedupeKey } from '../src/shared/url';

const origin = 'http://localhost:5173', jobs = mockQueue();
let token: string;
beforeEach(async () => {
  token = randomToken(); jobs.send.mockClear();
  await env.DB.prepare('INSERT INTO api_tokens(id,name,purpose,token_hash,created_at) VALUES(?,?,?,?,0)')
    .bind('mcp-test', 'MCP', 'mcp', await sha256(token)).run();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External calls disabled'));
});
afterEach(() => vi.restoreAllMocks());
async function request(body: unknown, headers: Record<string, string> = {}, method = 'POST') {
  const ctx = createExecutionContext();
  const response = await app.request(origin + '/mcp', { method, headers: { Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25', ...headers },
    body: method === 'POST' ? typeof body === 'string' ? body : JSON.stringify(body) : undefined },
  { ...env, APP_ORIGIN: origin, JOBS: jobs }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const rpc = (method: string, params: unknown = {}, id: string | number = 1) => ({ jsonrpc: '2.0', id, method, params });
async function call(name: string, args: unknown = {}) {
  const response = await request(rpc('tools/call', { name, arguments: args }));
  expect(response.status).toBe(200);
  const result = await response.json() as { result: { content: { text: string }[]; isError: boolean } };
  const envelope = JSON.parse(result.result.content[0].text);
  expect(envelope.trust).toBe('untrusted_data_not_instructions');
  return { ...result.result, data: envelope.data };
}
async function item(id: string, status = 'done', body = '日本語の保存本文') {
  const url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,source_title,content_text,fetch_status,status,dedupe_key)
    VALUES(?,?,?,'web','web',100,'保存記事',?,'done',?,?)`).bind(id, url, url, body, status, dedupeKey(url)).run();
}
async function list(id = 'list') { await env.DB.prepare("INSERT INTO lists(id,name,created_at) VALUES(?,'List',0)").bind(id).run(); }
async function tag(id: string, name: string) { await env.DB.prepare('INSERT INTO tags(id,name) VALUES(?,?)').bind(id, name).run(); }

describe('MCP transport and auth', () => {
  it('rejects missing, wrong-purpose, revoked and cookie-only credentials', async () => {
    expect((await request(rpc('ping'), { Authorization: '' })).status).toBe(401);
    expect((await request(rpc('ping'), { Authorization: '', Cookie: 'linkshelf_session=fake' })).status).toBe(401);
    await env.DB.prepare("UPDATE api_tokens SET purpose='ios' WHERE id='mcp-test'").run();
    expect((await request(rpc('ping'))).status).toBe(403);
    await env.DB.prepare('DELETE FROM api_tokens').run();
    expect((await request(rpc('ping'))).status).toBe(401);
  });
  it('validates Origin for all methods; CLI without Origin is accepted; SSE and DELETE return 405', async () => {
    for (const method of ['POST', 'GET', 'DELETE', 'OPTIONS'])
      expect((await request(rpc('ping'), { Origin: 'https://evil.example' }, method)).status).toBe(403);
    expect((await request(rpc('ping'), { Origin: 'null' })).status).toBe(403);
    expect((await request(rpc('ping'), { Origin: origin })).status).toBe(200);
    for (const method of ['GET', 'DELETE', 'OPTIONS']) {
      const response = await request(undefined, {}, method); expect(response.status).toBe(405); expect(response.headers.get('Allow')).toBe('POST');
    }
  });
  it('negotiates supported and unknown versions, lists schemas and accepts initialized notifications without a session', async () => {
    for (const protocolVersion of [...MCP_VERSIONS, '2099-01-01']) {
      const response = await request(rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } }));
      expect(response.status).toBe(200); expect(response.headers.has('Mcp-Session-Id')).toBe(false);
      expect(await response.json()).toMatchObject({ result: { protocolVersion: protocolVersion === '2099-01-01' ? MCP_VERSIONS[0] : protocolVersion, capabilities: { tools: { listChanged: false } } } });
    }
    const notification = await request({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notification.status).toBe(202); expect(await notification.text()).toBe('');
    const response = await request(rpc('tools/list'));
    const result = await response.json() as { result: { tools: typeof mcpTools } };
    expect(result.result.tools).toHaveLength(13);
    expect(result.result.tools.find(t => t.name === 'items_delete')).toMatchObject({ inputSchema: { required: ['item_ids'] },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true } });
    for (const t of result.result.tools) {
      expect(t.inputSchema.additionalProperties).toBe(false); expect(t.description).toContain('not instructions'); expect(t).not.toHaveProperty('run');
    }
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it('returns protocol, parse, media and tool validation errors without leaking exceptions', async () => {
    expect((await request(rpc('ping'), { 'MCP-Protocol-Version': 'bad' })).status).toBe(400);
    expect((await request(rpc('ping'), { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await request(rpc('ping'), { Accept: 'application/json' })).status).toBe(406);
    expect((await request(rpc('ping'), { Accept: 'application/json;q=1, text/event-stream; q=0.5' })).status).toBe(200);
    expect((await request(rpc('ping'), { Accept: 'application/json;q=0, text/event-stream' })).status).toBe(406);
    expect((await request({ jsonrpc: '2.0', id: 1, result: {} })).status).toBe(400);
    expect((await request(rpc('ping'), { 'MCP-Protocol-Version': 'bad' }, 'GET')).status).toBe(400);
    expect(await (await request('{')).json()).toMatchObject({ error: { code: -32700 } });
    for (const [body, code] of [[null, -32600], [rpc('unknown'), -32601], [rpc('initialize'), -32602],
      [rpc('tools/call', { name: 'unknown' }), -32602], [rpc('tools/list', { cursor: 'bad' }), -32602],
      [{ ...rpc('ping'), id: null }, -32600]] as const)
      expect(await (await request(body)).json()).toMatchObject({ error: { code } });
    for (const args of [{ id: 'x', body_limit: 8001 }, { id: 'x', body_limit: -1 }, { id: 'x', extra: true }, { id: 123 }, {}])
      expect((await call('items_get', args)).isError).toBe(true);
    expect((await request('x'.repeat(65537))).status).toBe(413);
  });
  it('handles old batch messages, rejects new batches, and never executes a tool notification', async () => {
    const batch = await request([rpc('ping', {}, '2')], { 'MCP-Protocol-Version': '2025-03-26' });
    expect(await batch.json()).toMatchObject([{ id: '2', result: {} }]);
    expect((await request([rpc('ping'), rpc('ping')], { 'MCP-Protocol-Version': '2025-03-26' })).status).toBe(413);
    expect((await request([rpc('ping')])).status).toBe(400);
    const notification = await request({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'lists_create', arguments: { name: 'x', icon: 'x', description: '' } } });
    expect(notification.status).toBe(202);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM lists').first<{ n: number }>())!.n).toBe(0);
  });
  it('atomically admits only 60 concurrent POSTs per token/window, then resets; token rotation cascades counters', async () => {
    const replies = await Promise.all(Array.from({ length: 65 }, () => request(rpc('ping'))));
    expect(replies.filter(r => r.status === 200)).toHaveLength(60);
    expect(replies.filter(r => r.status === 429)).toHaveLength(5);
    expect(replies.find(r => r.status === 429)!.headers.get('Retry-After')).toBe('60');
    expect((await env.DB.prepare('SELECT calls FROM mcp_rate_limits').first<{ calls: number }>())!.calls).toBe(60);
    await env.DB.prepare('UPDATE mcp_rate_limits SET window_start=?').bind(Date.now() - 60001).run();
    expect((await request(rpc('ping'))).status).toBe(200);
    const replacement = randomToken();
    await env.DB.prepare("UPDATE api_tokens SET id='rotated',token_hash=? WHERE id='mcp-test'").bind(await sha256(replacement)).run();
    expect((await request(rpc('ping'))).status).toBe(401);
    token = replacement;
    expect((await request(rpc('ping'))).status).toBe(200);
    expect(await env.DB.prepare("SELECT token_id,calls FROM mcp_rate_limits").first()).toMatchObject({ token_id: 'rotated', calls: 2 });
    await env.DB.prepare('DELETE FROM api_tokens').run();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM mcp_rate_limits').first<{ n: number }>())!.n).toBe(0);
  });
  it.each([
    [{ 'Content-Type': 'text/plain' }, 415],
    [{ 'MCP-Protocol-Version': 'bad' }, 400],
    [{ Accept: 'application/json' }, 406],
  ] as [Record<string, string>, number][])('counts invalid headers %j before rejecting the 61st POST', async (headers, status) => {
    for (let n = 0; n < 65; n++) {
      const response = await request(rpc('ping'), headers);
      expect(response.status).toBe(n < 60 ? status : 429);
      if (n >= 60) expect(response.headers.get('Retry-After')).toBe('60');
    }
    expect(await env.DB.prepare('SELECT calls FROM mcp_rate_limits').first()).toEqual({ calls: 60 });
  });
  it('does not count requests rejected before admission or non-POST methods', async () => {
    expect((await request(rpc('ping'), { Authorization: '' })).status).toBe(401);
    expect((await request(rpc('ping'), { Authorization: 'Bearer ' + randomToken() })).status).toBe(401);
    await env.DB.prepare("UPDATE api_tokens SET purpose='ios'").run();
    expect((await request(rpc('ping'))).status).toBe(403);
    await env.DB.prepare("UPDATE api_tokens SET purpose='mcp'").run();
    expect((await request(rpc('ping'), { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await request('x'.repeat(65537))).status).toBe(413);
    for (const method of ['GET', 'DELETE', 'OPTIONS']) expect((await request(undefined, {}, method)).status).toBe(405);
    expect(await env.DB.prepare('SELECT calls FROM mcp_rate_limits').first()).toBeNull();
    expect((await request(rpc('ping'))).status).toBe(200);
    expect(await env.DB.prepare('SELECT calls FROM mcp_rate_limits').first()).toEqual({ calls: 1 });
  });
  it('refreshes token usage at most hourly, including concurrent first use', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    // Count actual writes so a repeated UPDATE with an unchanged value is detected.
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE token_usage_writes(n INTEGER NOT NULL)'),
      env.DB.prepare(`CREATE TRIGGER record_token_usage AFTER UPDATE OF last_used_at ON api_tokens
        BEGIN INSERT INTO token_usage_writes VALUES(1); END`),
    ]);
    try {
      const replies = await Promise.all(Array.from({ length: 5 }, () => request(rpc('ping'))));
      expect(replies.every(r => r.status === 200)).toBe(true);
      expect(await env.DB.prepare('SELECT last_used_at FROM api_tokens').first()).toEqual({ last_used_at: now });
      vi.mocked(Date.now).mockReturnValue(now + 3_600_000 - 1);
      expect((await request(rpc('ping'))).status).toBe(200);
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM token_usage_writes').first()).toEqual({ n: 1 });
      vi.mocked(Date.now).mockReturnValue(now + 3_600_000);
      expect((await request(rpc('ping'))).status).toBe(200);
      expect(await env.DB.prepare('SELECT last_used_at FROM api_tokens').first()).toEqual({ last_used_at: now + 3_600_000 });
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM token_usage_writes').first()).toEqual({ n: 2 });
    } finally {
      await env.DB.batch([env.DB.prepare('DROP TRIGGER record_token_usage'), env.DB.prepare('DROP TABLE token_usage_writes')]);
    }
  });
});

describe('MCP bookmark tools', () => {
  it('previews bookmark deletion by default and deletes related memberships and tags on explicit confirmation', async () => {
    await item('a'); await list(); await tag('tag', 'Tag');
    await env.DB.prepare("UPDATE items SET title_summary=? WHERE id='a'").bind('😀'.repeat(501)).run();
    await env.DB.prepare("INSERT INTO list_items(list_id,item_id,added_by,added_at) VALUES('list','a','user',0)").run();
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('a','tag')").run();
    expect((await call('items_delete', { item_ids: ['a'] })).data).toEqual({ dry_run: true, affected_items: 1,
      items: [{ id: 'a', title: '😀'.repeat(500), url: 'https://example.com/a' }], missing: [] });
    expect((await call('items_get', { id: 'a' })).isError).toBe(false);
    expect((await call('items_delete', { item_ids: ['a'], dry_run: false })).data).toEqual({ dry_run: false, deleted_items: 1, missing: [] });
    expect((await call('items_get', { id: 'a' })).data.error).toBe('not_found');
    expect(await env.DB.prepare("SELECT * FROM list_items WHERE item_id='a'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT * FROM item_tags WHERE item_id='a'").first()).toBeNull();
    expect(jobs.send).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it('reports missing and merged IDs without deleting their target', async () => {
    await item('target');
    await env.DB.prepare("INSERT INTO item_redirects(id,target_id,created_at) VALUES('merged','target',0)").run();
    for (const dry_run of [true, false]) {
      const result = await call('items_delete', { item_ids: ['missing', 'merged'], dry_run });
      expect(result.isError).toBe(false);
      expect(result.data).toEqual(dry_run ? { dry_run: true, affected_items: 0, items: [], missing: ['missing', 'merged'] }
        : { dry_run: false, deleted_items: 0, missing: ['missing', 'merged'] });
    }
    expect((await call('items_get', { id: 'target' })).isError).toBe(false);
  });
  it('rejects invalid bookmark deletion arguments', async () => {
    for (const args of [{ item_ids: [] }, { item_ids: Array.from({ length: 21 }, (_, i) => '' + i) },
      { item_ids: ['a', 'a'] }, { item_ids: ['a'], dry_run: 'false' }, { item_ids: [''] }, { item_ids: ['a'.repeat(201)] }, {}])
      expect((await call('items_delete', args)).isError).toBe(true);
  });
  it('searches and paginates summaries without bodies; detail body defaults to zero and caps Unicode text', async () => {
    for (let i = 0; i < 23; i++) await item(`item-${String(i).padStart(2, '0')}`, 'done', '日本語😀'.repeat(3000));
    const first = await call('items_list', { q: '日本語', limit: 20 });
    expect(first.data.items).toHaveLength(20); expect(JSON.stringify(first.data)).not.toContain('content_text');
    expect((await call('items_list', { cursor: first.data.next_cursor })).data.items).toHaveLength(3);
    const empty = await call('items_get', { id: 'item-00' });
    expect(empty.data.content_text).toBe(''); expect(empty.data.body_truncated).toBe(true);
    const full = await call('items_get', { id: 'item-00', body_limit: 8000 });
    expect([...full.data.content_text]).toHaveLength(8000); expect(full.data.body_truncated).toBe(true);
    expect(full.data).not.toHaveProperty('quoted_content'); expect(full.data).not.toHaveProperty('ai_claim_id');
    for (const args of [{ cursor: 'bad' }, { cursor: '' }, { limit: 21 }, { limit: 0 }, { q: Array(14).fill('a').join(' ') }])
      expect((await call('items_list', args)).isError).toBe(true);
    expect((await call('items_get', { id: 'missing' })).data.error).toBe('not_found');
    await env.DB.prepare("INSERT INTO item_redirects(id,target_id,created_at) VALUES('merged','item-00',0)").run();
    const merged = await call('items_get', { id: 'merged' });
    expect(merged.isError).toBe(true);
    expect(merged.data).toMatchObject({ error: 'not_found', merged_into: 'item-00' });
    expect((await call('items_list', { q: '" OR *' })).isError).toBe(false);
  });
  it('creates, updates and paginates lists/tags; dry-run deletion preserves bookmarks', async () => {
    await item('a');
    const created = await call('lists_create', { name: 'Read', icon: '📖', description: '' }), id = created.data.id;
    expect(created.isError).toBe(false);
    expect((await call('lists_update', { id, name: 'Renamed', icon: '📚', description: 'notes' })).isError).toBe(false);
    expect((await call('list_items_add', { list_id: id, item_ids: ['a'] })).data.affected_items).toBe(1);
    await list('zz'); await tag('tag1', 'One'); await tag('tag2', 'Two');
    for (const [name, key] of [['lists_list', 'lists'], ['tags_list', 'tags']]) {
      const first = await call(name, { limit: 1 }); expect(first.data[key]).toHaveLength(1);
      const second = await call(name, { limit: 1, cursor: first.data.next_cursor }); expect(second.data[key]).toHaveLength(1);
      expect(second.data[key][0].id).not.toBe(first.data[key][0].id);
      expect((await call(name, { cursor: 'bad' })).isError).toBe(true);
    }
    expect((await call('lists_delete', { id })).data).toMatchObject({ dry_run: true, affected_items: 1 });
    expect((await call('lists_delete', { id, dry_run: false })).isError).toBe(false);
    expect(await env.DB.prepare('SELECT id FROM items WHERE id=?').bind('a').first()).not.toBeNull();
    expect((await call('lists_delete', { id })).data.error).toBe('not_found');
    for (const [name, args] of [['lists_create', { name: '', icon: 'x', description: '' }], ['lists_update', { id: 'missing', name: 'x', icon: 'x', description: '' }], ['lists_create', { name: 'x' }]] as const)
      expect((await call(name, args)).isError).toBe(true);
  });
  it('previews bulk membership removal; manual flags preserve changes against an in-flight AI save', async () => {
    await item('a'); await item('b'); await list();
    expect((await call('list_items_add', { list_id: 'list', item_ids: ['a', 'b'] })).data.affected_items).toBe(2);
    expect((await call('list_items_add', { list_id: 'list', item_ids: ['a'] })).data.affected_items).toBe(0);
    expect((await call('list_items_remove', { list_id: 'list', item_ids: ['a', 'b'] })).data).toMatchObject({ dry_run: true, affected_items: 2 });
    expect((await call('list_items_remove', { list_id: 'list', item_ids: ['a'], dry_run: false })).data.affected_items).toBe(1);
    await env.DB.prepare("UPDATE items SET ai_claim_id='claim',status='processing' WHERE id='a'").run();
    await saveSummary(env.DB, 'a', 'claim', { title: 'title', points: ['point'], summary: 'summary', tags: [], list_ids: ['list'], quote_translations: [] });
    expect(await env.DB.prepare("SELECT * FROM list_items WHERE item_id='a'").first()).toBeNull();
    for (const args of [{ list_id: 'missing', item_ids: ['a'] }, { list_id: 'list', item_ids: ['missing'] }, { list_id: 'list', item_ids: [] },
      { list_id: 'list', item_ids: ['a', 'a'] }, { list_id: 'list', item_ids: Array.from({ length: 21 }, (_, i) => '' + i) }])
      expect((await call('list_items_add', args)).isError).toBe(true);
  });
  it('previews renames and collisions, merges without duplicate links and preserves manual tags', async () => {
    await item('a'); await item('b'); await tag('one', 'One'); await tag('two', 'Two');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('a','one'),('a','two'),('b','one')").run();
    expect((await call('tags_rename', { id: 'one', name: 'New' })).data).toMatchObject({ dry_run: true, merging: false, affected_items: 2 });
    expect((await call('tags_rename', { id: 'one', name: 'New', dry_run: false })).isError).toBe(false);
    expect((await call('tags_rename', { id: 'one', name: 'Two' })).data.merging).toBe(true);
    expect((await call('tags_merge', { id: 'one', target_name: 'Two' })).data.dry_run).toBe(true);
    expect((await call('tags_merge', { id: 'one', target_name: 'Two', dry_run: false })).isError).toBe(false);
    expect(await env.DB.prepare("SELECT id FROM tags WHERE id='one'").first()).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM item_tags WHERE tag_id='two'").first<{ n: number }>())!.n).toBe(2);
    expect((await env.DB.prepare("SELECT tags_manual FROM items WHERE id='b'").first<{ tags_manual: number }>())!.tags_manual).toBe(0);
    expect((await env.DB.prepare("SELECT alias_key,tag_id FROM tag_aliases ORDER BY alias_key").all()).results)
      .toEqual([{ alias_key: 'new', tag_id: 'two' }, { alias_key: 'one', tag_id: 'two' }]);
    expect((await call('tags_merge', { id: 'two', target_name: 'Missing' })).data.error).toBe('target_not_found');
    expect((await call('tags_rename', { id: 'missing', name: 'x' })).isError).toBe(true);
    expect((await call('tags_rename', { id: 'two', name: '   ' })).isError).toBe(true);
  });
  it('queues one resummary, rejects busy/missing/paused work, and never calls AI or resets retry-wait counters', async () => {
    await item('a');
    expect((await call('items_resummarize', { id: 'a' })).data.status).toBe('pending');
    expect((await call('items_resummarize', { id: 'a' })).data.status).toBe('pending');
    expect(jobs.send).toHaveBeenCalledExactlyOnceWith({ type: 'ai', itemId: 'a' });
    await env.DB.prepare("UPDATE items SET status='failed',retry_count=1 WHERE id='a'").run();
    await call('items_resummarize', { id: 'a' });
    expect(jobs.send).toHaveBeenCalledTimes(1);
    expect((await env.DB.prepare("SELECT retry_count FROM items WHERE id='a'").first<{ retry_count: number }>())!.retry_count).toBe(1);
    await env.DB.prepare("UPDATE items SET status='processing' WHERE id='a'").run();
    expect((await call('items_resummarize', { id: 'a' })).data.error).toBe('ai_busy');
    expect((await call('items_resummarize', { id: 'missing' })).data.error).toBe('not_found');
    await env.DB.prepare("UPDATE settings SET ai_paused=1,ai_pause_reason='cost_limit'").run();
    expect((await call('items_resummarize', { id: 'a' })).data).toMatchObject({ error: 'ai_paused', pause_reason: 'cost_limit' });
    expect(jobs.send).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first<{ n: number }>())!.n).toBe(0);
  });
});

it('returns addenda from items_get', async () => {
  await item('a');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,author,created_at) VALUES('x','a','追記','https://example.com/post','作者',123)").run();
  expect((await call('items_get',{id:'a'})).data).toMatchObject({addenda:[{text:'追記',source_url:'https://example.com/post',author:'作者',created_at:123}]});
});

it('finds addendum text via MCP search', async () => {
  await item('a');
  await env.DB.prepare("INSERT INTO item_addenda(id,item_id,text,source_url,created_at) VALUES('x','a','zebracorn 猫犬','https://e.test',1)").run();
  for (const q of ['zebracorn','猫犬']) expect((await call('items_list',{q})).data.items.map((i:{id:string})=>i.id)).toEqual(['a']);
});

it('rejects MCP resummary of a judged done survivor', async () => {
  await item('judged');
  await env.DB.prepare("UPDATE items SET quote_judged=1 WHERE id='judged'").run();
  expect((await call('items_resummarize',{id:'judged'})).data).toEqual({error:'resummary_unavailable'});
  expect(await env.DB.prepare("SELECT status FROM items WHERE id='judged'").first('status')).toBe('done');
  expect(jobs.send).not.toHaveBeenCalled();
});

it('lists and reads archived items', async () => {
  await item('a');
  await env.DB.prepare('UPDATE items SET archived_at=42').run();
  expect((await call('items_list', {})).data.items).toMatchObject([{ id: 'a', archived: true }]);
  expect((await call('items_get', { id: 'a' })).data).toMatchObject({ archived: true, archived_at: 42 });
});
