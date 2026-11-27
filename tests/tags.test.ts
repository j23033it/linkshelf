import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/server';
import { encrypt, randomToken, sha256 } from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME } from '../src/server/auth/session';
import { validateSummary } from '../src/server/ai/model';
import { saveSummary } from '../src/server/ai/process';
import { validateSuggestions } from '../src/server/tag-suggestions';
import { renameTag } from '../src/server/library-operations';
import { findTagByName, mergeTags, resolveTagNames } from '../src/server/tags';
import { tagKey } from '../src/shared/tag';
import { countingDb } from './counting-db';
import { mockQueue } from './queue-mock';

const origin = 'http://localhost:5173', secret = btoa('t'.repeat(32)), jobs = mockQueue();
const bindings = { ...env, JOBS: jobs, RP_ID: 'localhost', APP_ORIGIN: origin, SETUP_SECRET: '',
  ENCRYPTION_KEY: secret, CF_AIG_TOKEN: 'test-token', CF_ACCOUNT_ID: 'test-account', AI_GATEWAY_ID: 'test-gateway' };
let cookie = '';
async function request(path: string, method = 'GET', body?: unknown, envBindings = bindings) {
  return app.request(origin + path, { method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) }, envBindings, createExecutionContext());
}
async function configure(extra = '') {
  const encrypted = await encrypt('test-provider-key', secret);
  await env.DB.prepare(`UPDATE settings SET ai_provider='openai',ai_model='gpt-6-luna',ai_api_key_encrypted=?,tag_suggested_at=0${extra ? ', ' + extra : ''}`)
    .bind(encrypted).run();
}
async function tag(id: string, name: string, nameKey: string | null = tagKey(name)) {
  await env.DB.prepare('INSERT INTO tags(id,name,name_key) VALUES(?,?,?)').bind(id, name, nameKey).run();
}
async function item(id: string) {
  const url = `https://example.com/${id}`;
  await env.DB.prepare(`INSERT INTO items(id,url,canonical_url,kind,source,created_at,dedupe_key)
    VALUES(?,?,?,'web','web',0,?)`).bind(id, url, url, url).run();
}
const completion = (data: unknown, usage: unknown = { prompt_tokens: 100, completion_tokens: 50 }) =>
  Response.json({ choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }], usage });

describe('canonical tag keys and name resolution', () => {
  it('collapses case, width, whitespace, hyphen variants, underscores, dots and middle dots', () => {
    for (const name of ['claude-code', 'Claude Code', 'ClaudeCode', 'ｃｌａｕｄｅ＿ｃｏｄｅ',
      'Claude\u2010Code', 'Claude\u2011Code', 'Claude\u2012Code', 'Claude\u2013Code', 'Claude\u2014Code',
      'Claude\u2015Code', 'Claude\u2212Code', 'Claude_Code', 'Claude.Code', 'Claude・Code', '  CLAUDE\tCODE  '])
      expect(tagKey(name)).toBe('claudecode');
    expect(tagKey('fooーbar')).toBe('fooーbar');
    expect(tagKey('  ---  ')).toBe('---');
    expect(tagKey('   ')).toBe('');
  });
  it('resolves name_key, then alias, then creates a new tag', async () => {
    await tag('a', 'Claude Code');
    await tag('b', 'JavaScript');
    await env.DB.prepare("INSERT INTO tag_aliases(alias_key,tag_id) VALUES('js','b')").run();
    const resolved = await resolveTagNames(env.DB, ['claude-code', 'js', 'New Tag', 'New Tag']);
    expect(resolved.map(t => t.name)).toEqual(['Claude Code', 'JavaScript', 'New Tag']);
    expect(resolved[2]).toMatchObject({ name: 'New Tag', name_key: 'newtag' });
    expect((await env.DB.prepare("SELECT name,name_key FROM tags WHERE name='New Tag'").first()))
      .toEqual({ name: 'New Tag', name_key: 'newtag' });
    expect((await findTagByName(env.DB, 'ClaudeCode'))?.id).toBe('a');
    expect((await findTagByName(env.DB, 'js'))?.id).toBe('b');
  });
  it('canonicalizes alias and key matches in AI summaries and still allows one new tag', () => {
    const tags = [{ id: 'a', name: 'claude-code' }, { id: 'b', name: 'JavaScript', aliases: ['js'] }];
    const valid = { title: '記事の内容を表す日本語タイトルです', points: ['要点その一です', '要点その二です', '要点その三です'],
      summary: 'これは日本語の記事の要約本文です。', tags: ['Claude Code', 'js', '新規'], list_ids: [] };
    expect(validateSummary(JSON.stringify(valid), tags, []).tags).toEqual(['claude-code', 'JavaScript', '新規']);
    expect(validateSummary(JSON.stringify({ ...valid, tags: ['js', 'Claude Code', '別の新規'] }), tags, []).tags)
      .toEqual(['JavaScript', 'claude-code', '別の新規']);
  });
});

describe('tag suggestion and apply API', () => {
  beforeEach(async () => {
    const token = randomToken(), now = Date.now();
    await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME).run();
    cookie = `${SESSION_COOKIE}=${token}`;
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('External calls disabled'));
  });
  afterEach(() => vi.restoreAllMocks());
  it('returns candidates with ids and counts, settles the suggestion cost, and enforces the 60-second cooldown', async () => {
    await configure(); await tag('a', 'claude-code'); await tag('b', 'github');
    await item('i1'); await item('i2');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a'),('i2','b')").run();
    vi.mocked(fetch).mockImplementation(async () => completion({ merges: [{ target: 'Claude Code', sources: ['claude-code'] }],
      renames: [{ from: 'github', to: 'GitHub' }] }));
    const response = await request('/api/tags/suggestions', 'POST', {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      merges: [{ target: { id: 'a', name: 'Claude Code', count: 1 }, sources: [{ id: 'a', name: 'claude-code', count: 1 }] }],
      renames: [{ from: { id: 'b', name: 'github', count: 1 }, to: 'GitHub' }],
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({
      max_completion_tokens: 1000,
      response_format: { type: 'json_schema', json_schema: { name: 'tag_suggestions', strict: true } },
    });
    expect(await env.DB.prepare('SELECT purpose,service_slot,state FROM ai_usage').first())
      .toEqual({ purpose: 'tag_suggest', service_slot: 'primary', state: 'settled' });
    expect((await request('/api/tags/suggestions', 'POST', {})).status).toBe(429);
    expect(fetch).toHaveBeenCalledOnce();
    await env.DB.prepare('UPDATE settings SET tag_suggested_at=?').bind(Date.now() - 60_001).run();
    expect((await request('/api/tags/suggestions', 'POST', {})).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['unconfigured', ''],
    ['paused', "ai_paused=1,ai_pause_reason='cost_limit'"],
  ] as const)('never calls AI when %s', async (_name, extra) => {
    await configure(extra);
    if (_name === 'unconfigured') await env.DB.prepare('UPDATE settings SET ai_provider=NULL').run();
    await tag('a', 'One'); await tag('b', 'Two');
    const response = await request('/api/tags/suggestions', 'POST', {});
    expect(response.status).toBe(409);
    expect(fetch).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first<{ n: number }>()).toEqual({ n: 0 });
  });
  it('uses only the primary slot, never falls back, and settles the failed reservation', async () => {
    await configure("cost_limit_1h=100,cost_limit_24h=100");
    await env.DB.prepare(`UPDATE settings SET ai_fallback_provider='engy',ai_fallback_model='deepseek-v4.1-flash-1017',
      ai_fallback_api_key_encrypted=?`).bind(await encrypt('fallback-key', secret)).run();
    await tag('a', 'One'); await tag('b', 'Two');
    vi.mocked(fetch).mockResolvedValue(new Response('', { status: 503 }));
    const response = await request('/api/tags/suggestions', 'POST', {});
    expect(response.status).toBe(502);
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('/openai/chat/completions');
    expect(await env.DB.prepare('SELECT purpose,service_slot,state,error FROM ai_usage').first())
      .toEqual({ purpose: 'tag_suggest', service_slot: 'primary', state: 'uncertain', error: 'ai_http_503' });
  });
  it('settles the reservation when the provider response times out', async () => {
    await configure();
    await tag('a', 'One'); await tag('b', 'Two');
    const timeout = AbortSignal.timeout.bind(AbortSignal), cancel = vi.fn();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(10));
    vi.mocked(fetch).mockResolvedValue(new Response(new ReadableStream({ cancel })));
    expect((await request('/api/tags/suggestions', 'POST', {})).status).toBe(502);
    expect(cancel).toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT state,error FROM ai_usage').first()).toEqual({ state: 'uncertain', error: 'ai_timeout' });
  });
  it('refuses suggestions when the daily limit is zero without calling AI', async () => {
    await configure('daily_limit=0'); await tag('a', 'One'); await tag('b', 'Two');
    const response = await request('/api/tags/suggestions', 'POST', {});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'daily_limit_reached' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_usage').first<{ n: number }>()).toEqual({ n: 0 });
  });
  it('drops invalid, duplicate and overflow candidates and does not count them as a daily summary', async () => {
    await configure();
    for (let i = 0; i < 35; i++) await tag('t' + i, 'tag' + i);
    const merges: unknown[] = [
      { target: 'New', sources: ['missing'] },
      { target: 'New', sources: ['tag0', 'tag0'] },
      { target: 'tag1', sources: ['tag1'] },
      ...Array.from({ length: 31 }, (_, i) => ({ target: 'Target ' + i, sources: ['tag' + (i + 2)] })),
    ];
    vi.mocked(fetch).mockResolvedValue(completion({ merges, renames: [{ from: 'tag34', to: 'Tag 34' }] }));
    const response = await request('/api/tags/suggestions', 'POST', {});
    expect(response.status).toBe(200);
    const data = await response.json() as { merges: unknown[]; renames: unknown[] };
    expect(data.merges).toHaveLength(30);
    expect(data.renames).toHaveLength(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE purpose='summary'").first<{ n: number }>()).toEqual({ n: 0 });
  });
  it('does not call AI when there are more than 500 tags', async () => {
    await configure();
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<501)
      INSERT INTO tags(id,name) SELECT printf('t%03d',x),printf('Tag %03d',x) FROM n`).run();
    const response = await request('/api/tags/suggestions', 'POST', {});
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'too_many_tags' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('applies approved merges and renames without calling AI and keeps aliases', async () => {
    await configure(); await tag('a', 'ReactJS'); await tag('b', 'React JSX'); await tag('c', 'github');
    for (const id of ['i1', 'i2', 'i3']) await item(id);
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a'),('i2','b'),('i3','c')").run();
    const response = await request('/api/tags/apply', 'POST', {
      merges: [{ target_name: 'React', source_ids: ['a', 'b'] }],
      renames: [{ tag_id: 'c', name: 'GitHub' }],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, merged: 2, renamed: 1, skipped: 0 });
    expect(fetch).not.toHaveBeenCalled();
    const tags = (await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY name').all()).results as { id: string; name: string; name_key: string }[];
    expect(tags.map(({ name, name_key }) => ({ name, name_key })))
      .toEqual([{ name: 'GitHub', name_key: 'github' }, { name: 'React', name_key: 'react' }]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM item_tags WHERE tag_id=?').bind(tags[1].id).first<{ n: number }>())).toEqual({ n: 2 });
    expect((await env.DB.prepare("SELECT alias_key,tag_id FROM tag_aliases ORDER BY alias_key").all()).results)
      .toEqual([{ alias_key: 'reactjs', tag_id: tags[1].id }, { alias_key: 'reactjsx', tag_id: tags[1].id }]);
    expect((await env.DB.prepare('SELECT tags_manual FROM items').all<{ tags_manual: number }>()).results.every(row => row.tags_manual === 0)).toBe(true);
  });
  it('rejects invalid apply input without changing tags', async () => {
    await configure(); await tag('a', 'One');
    for (const body of [null, {}, { merges: [], renames: [], extra: true }, { merges: [{ target_name: '', source_ids: ['a'] }], renames: [] },
      { merges: [{ target_name: 'X', source_ids: [] }], renames: [] },
      { merges: [{ target_name: 'X', source_ids: ['a', 'a'] }], renames: [] },
      { merges: Array.from({ length: 31 }, () => ({ target_name: 'X', source_ids: ['a'] })), renames: [] }]) {
      expect((await request('/api/tags/apply', 'POST', body)).status).toBe(400);
    }
    expect((await env.DB.prepare('SELECT id,name FROM tags').all()).results).toEqual([{ id: 'a', name: 'One' }]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('keeps a same-key tag as the survivor and renames its display name', async () => {
    await tag('a', 'claude-code'); await item('i1');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a')").run();
    const response = await request('/api/tags/apply', 'POST', {
      merges: [{ target_name: 'Claude Code', source_ids: ['a'] }], renames: [],
    });
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 1, skipped: 0 });
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags').all()).results)
      .toEqual([{ id: 'a', name: 'Claude Code', name_key: 'claudecode' }]);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results).toEqual([{ item_id: 'i1', tag_id: 'a' }]);
  });
  it('renames a key that was NULL without colliding with a keyed survivor', async () => {
    await tag('legacy', 'github', null);
    const response = await request('/api/tags/apply', 'POST', { merges: [], renames: [{ tag_id: 'legacy', name: 'GitHub' }] });
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 1, skipped: 0 });
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags').all()).results)
      .toEqual([{ id: 'legacy', name: 'GitHub', name_key: 'github' }]);
  });
  it('updates the key and keeps the old key as an alias when renaming across keys', async () => {
    await configure(); await tag('js', 'JS'); await item('i1');
    const response = await request('/api/tags/apply', 'POST', { merges: [], renames: [{ tag_id: 'js', name: 'JavaScript' }] });
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 1, skipped: 0 });
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags').all()).results)
      .toEqual([{ id: 'js', name: 'JavaScript', name_key: 'javascript' }]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases').all()).results)
      .toEqual([{ alias_key: 'js', tag_id: 'js' }]);
    for (const name of ['JavaScript', 'javascript', 'JS']) {
      expect((await resolveTagNames(env.DB, [name]))[0])
        .toMatchObject({ id: 'js', name: 'JavaScript', name_key: 'javascript' });
    }
    await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim' WHERE id='i1'").run();
    await saveSummary(env.DB, 'i1', 'claim', { title: 'タイトル', points: ['要点'], summary: '要約',
      tags: ['JavaScript'], list_ids: [], quote_translations: [] });
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results)
      .toEqual([{ item_id: 'i1', tag_id: 'js' }]);
  });
  it('merges into a tag that already holds the new key on a cross-key rename', async () => {
    await configure(); await tag('js', 'JS'); await tag('j', 'javascript'); await item('i1');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','js')").run();
    const response = await request('/api/tags/apply', 'POST', { merges: [], renames: [{ tag_id: 'js', name: 'JavaScript' }] });
    expect(await response.json()).toEqual({ ok: true, merged: 1, renamed: 1, skipped: 0 });
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags').all()).results)
      .toEqual([{ id: 'j', name: 'JavaScript', name_key: 'javascript' }]);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results)
      .toEqual([{ item_id: 'i1', tag_id: 'j' }]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases').all()).results)
      .toEqual([{ alias_key: 'js', tag_id: 'j' }]);
  });
  it('skips missing and overlapping candidates instead of failing the request', async () => {
    await tag('a', 'One'); await tag('b', 'Two');
    const response = await request('/api/tags/apply', 'POST', {
      merges: [{ target_name: 'X', source_ids: ['missing'] }, { target_name: 'Merged', source_ids: ['a'] }],
      renames: [{ tag_id: 'a', name: 'Again' }],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, merged: 1, renamed: 0, skipped: 2 });
    expect((await env.DB.prepare('SELECT name FROM tags ORDER BY name').all()).results).toEqual([{ name: 'Merged' }, { name: 'Two' }]);
  });
  it('reports a stale merge as skipped and keeps the source assignments and aliases', async () => {
    await configure(); await tag('a', 'Alpha'); await tag('b', 'Beta'); await tag('c', 'Gamma');
    await item('i1');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a')").run();
    await env.DB.prepare("INSERT INTO tag_aliases(alias_key,tag_id) VALUES('keepme','a')").run();
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      // Another request merges the destination B into C before our A->B batch.
      await mergeTags(env.DB, { id: 'b', name: 'Beta', name_key: 'beta' },
        { id: 'c', name: 'Gamma', name_key: 'gamma' });
      return realBatch(statements);
    });
    const response = await request('/api/tags/apply', 'POST', {
      merges: [{ target_name: 'Beta', source_ids: ['a'] }], renames: [],
    });
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 0, skipped: 1 });
    expect((await env.DB.prepare('SELECT id,name FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'a', name: 'Alpha' }, { id: 'c', name: 'Gamma' }]);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results)
      .toEqual([{ item_id: 'i1', tag_id: 'a' }]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases ORDER BY alias_key').all()).results)
      .toEqual([{ alias_key: 'beta', tag_id: 'c' }, { alias_key: 'keepme', tag_id: 'a' }]);
  });
  it.each(['merge', 'rename'])('skips a stale %s after the source is renamed', async kind => {
    await tag('a', 'Alpha'); await tag('b', 'Beta'); await item('i1');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a')").run();
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await env.DB.prepare("UPDATE tags SET name='Gamma',name_key='gamma' WHERE id='a'").run();
      return realBatch(statements);
    });
    const body = kind === 'merge' ? { merges: [{ target_name: 'Beta', source_ids: ['a'] }], renames: [] }
      : { merges: [], renames: [{ tag_id: 'a', name: 'Delta' }] };
    const response = await request('/api/tags/apply', 'POST', body);
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 0, skipped: 1 });
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'a', name: 'Gamma', name_key: 'gamma' }, { id: 'b', name: 'Beta', name_key: 'beta' }]);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results).toEqual([{ item_id: 'i1', tag_id: 'a' }]);
    expect((await env.DB.prepare('SELECT * FROM tag_aliases').all()).results).toEqual([]);
  });
  it.each(['Beta', 'New'])('does not partially merge multiple sources into %s when one is stale', async target => {
    await tag('a', 'Alpha'); await tag('b', 'Beta'); await tag('c', 'Charlie');
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await env.DB.prepare("UPDATE tags SET name='Gamma',name_key='gamma' WHERE id='c'").run();
      return realBatch(statements);
    });
    const response = await request('/api/tags/apply', 'POST', {
      merges: [{ target_name: target, source_ids: ['a', 'c'] }], renames: [],
    });
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 0, skipped: 1 });
    expect((await env.DB.prepare('SELECT id,name FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }]);
    expect((await env.DB.prepare('SELECT * FROM tag_aliases').all()).results).toEqual([]);
  });
  it.each(['a', 'c'])('skips the entire multi-source merge when %s was merged away', async stale => {
    await tag('a', 'Alpha'); await tag('b', 'Beta'); await tag('c', 'Charlie'); await tag('o', 'Other');
    await item('i1'); await item('i2');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a'),('i2','c')").run();
    await env.DB.prepare("INSERT INTO tag_aliases(alias_key,tag_id) VALUES('aliasa','a'),('aliasc','c')").run();
    const realBatch = env.DB.batch.bind(env.DB);
    let before: unknown;
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await mergeTags(env.DB, stale === 'a' ? { id: 'a', name: 'Alpha', name_key: 'alpha' }
        : { id: 'c', name: 'Charlie', name_key: 'charlie' }, { id: 'o', name: 'Other', name_key: 'other' });
      before = await Promise.all(['tags', 'tag_aliases', 'item_tags'].map(t => env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1,2`).all()));
      return realBatch(statements);
    });
    const response = await request('/api/tags/apply', 'POST', { merges: [{ target_name: 'Beta', source_ids: ['a', 'c'] }], renames: [] });
    expect(await response.json()).toEqual({ ok: true, merged: 0, renamed: 0, skipped: 1 });
    const after = await Promise.all(['tags', 'tag_aliases', 'item_tags'].map(t => env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1,2`).all()));
    expect(after.map(r => r.results)).toEqual((before as typeof after).map(r => r.results));
  });
  it('applies 30 candidates within the D1 Free query budget', async () => {
    for (let i = 0; i < 30; i++) await tag('t' + i, 'tag' + i);
    const counting = countingDb(env.DB);
    const response = await request('/api/tags/apply', 'POST', {
      merges: Array.from({ length: 30 }, (_, i) => ({ target_name: 'Merged ' + i, source_ids: ['t' + i] })), renames: [],
    }, { ...bindings, DB: counting.db });
    expect(response.status).toBe(200);
    expect(counting.state.queries).toBeLessThanOrEqual(10);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM tags').first<{ n: number }>()).toEqual({ n: 30 });
  });
});

describe('summary tag writes share one guarded batch', () => {
  beforeEach(async () => {
    const token = randomToken(), now = Date.now();
    await env.DB.prepare('INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(), await sha256(token), now, now, now + SESSION_LIFETIME).run();
    cookie = `${SESSION_COOKIE}=${token}`;
  });
  const summary = (tags: string[]) => ({ title: 'タイトル', points: ['要点'], summary: '要約', tags, list_ids: [], quote_translations: [] });
  it('resolves a tag merged away between planning and the batch to its survivor', async () => {
    await item('i1');
    await tag('s', 'claude-code'); await tag('t', 'Target');
    await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim' WHERE id='i1'").run();
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await mergeTags(env.DB, { id: 's', name: 'claude-code', name_key: 'claudecode' },
        { id: 't', name: 'Target', name_key: 'target' });
      return realBatch(statements);
    });
    await saveSummary(env.DB, 'i1', 'claim', summary(['claude-code']));
    expect((await env.DB.prepare('SELECT id,name_key FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 't', name_key: 'target' }]);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results).toEqual([{ item_id: 'i1', tag_id: 't' }]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases').all()).results).toEqual([{ alias_key: 'claudecode', tag_id: 't' }]);
  });
  it('prefers a keyed tag over a legacy NULL-key tag with the same name key', async () => {
    await item('i1');
    await tag('legacy', 'claude-code', null); await tag('keyed', 'Claude Code');
    await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim' WHERE id='i1'").run();
    await saveSummary(env.DB, 'i1', 'claim', summary(['claude-code']));
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results).toEqual([{ item_id: 'i1', tag_id: 'keyed' }]);
    expect((await env.DB.prepare('SELECT id,name,name_key FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'keyed', name: 'Claude Code', name_key: 'claudecode' },
        { id: 'legacy', name: 'claude-code', name_key: null }]);
  });
  it('classifies a legacy NULL-key name onto the keyed tag in one batch', async () => {
    await item('i1');
    await tag('legacy', 'claude-code', null); await tag('keyed', 'Claude Code');
    const response = await request('/api/items/i1/classification', 'PUT', { tags: ['claude-code'], list_ids: [] });
    expect(response.status).toBe(200);
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results).toEqual([{ item_id: 'i1', tag_id: 'keyed' }]);
    expect((await env.DB.prepare('SELECT tags_manual FROM items WHERE id=?').bind('i1').first())).toEqual({ tags_manual: 1 });
  });
  it('canonicalizes aliases so one tag cannot appear in two suggestions', () => {
    const tags = [
      { id: 'a', name: 'claude-code', name_key: 'claudecode', aliases: '["cc"]', count: 2 },
      { id: 'b', name: 'TypeScript', name_key: 'typescript', aliases: '[]', count: 1 },
    ];
    const content = JSON.stringify({
      merges: [{ target: 'Claude Code', sources: ['claude-code', 'cc'] }, { target: 'Elsewhere', sources: ['cc'] }],
      renames: [{ from: 'cc', to: 'Claude' }],
    });
    const result = validateSuggestions(content, tags);
    expect(result.merges).toEqual([{ target: { id: 'a', name: 'Claude Code', count: 2 },
      sources: [{ id: 'a', name: 'claude-code', count: 2 }] }]);
    expect(result.renames).toEqual([]);
    expect(validateSuggestions(JSON.stringify({ merges: [], renames: [{ from: 'TypeScript', to: 'Ts' }] }), tags))
      .toEqual({ merges: [], renames: [{ from: { id: 'b', name: 'TypeScript', count: 1 }, to: 'Ts' }] });
  });
  it('bounds MCP tag rename and merge queries', async () => {
    await tag('a', 'One'); await tag('b', 'Two');
    await env.DB.prepare(`INSERT INTO tags(id,name,name_key) VALUES('c','Three','three')`).run();
    const counting = countingDb(env.DB);
    expect((await renameTag(counting.db, 'a', 'Renamed', false)).merging).toBe(false);
    expect((await renameTag(counting.db, 'b', 'Two', false)).merging).toBe(false);
    expect((await renameTag(counting.db, 'c', 'Renamed', false)).merging).toBe(true);
    expect(counting.state.queries).toBeLessThanOrEqual(12);
  });
  it('resolves names in a constant number of queries', async () => {
    await tag('a', 'One'); await tag('b', 'Two');
    const counting = countingDb(env.DB);
    await resolveTagNames(counting.db, ['One', 'Two', 'Three']);
    expect(counting.state.queries).toBeLessThanOrEqual(6);
    await item('i1');
    await env.DB.prepare("UPDATE items SET status='processing',ai_claim_id='claim' WHERE id='i1'").run();
    const saving = countingDb(env.DB);
    await saveSummary(saving.db, 'i1', 'claim', summary(['One', 'New']));
    expect(saving.state.queries).toBeLessThanOrEqual(6);
  });
});

describe('guarded tag merge', () => {
  it('becomes a complete no-op when the destination was merged away before the batch', async () => {
    await tag('a', 'Alpha'); await tag('b', 'Beta'); await tag('c', 'Gamma');
    await item('i1');
    await env.DB.prepare("INSERT INTO item_tags(item_id,tag_id) VALUES('i1','a')").run();
    await env.DB.prepare("INSERT INTO tag_aliases(alias_key,tag_id) VALUES('oldalpha','a')").run();
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await mergeTags(env.DB, { id: 'b', name: 'Beta', name_key: 'beta' },
        { id: 'c', name: 'Gamma', name_key: 'gamma' });
      return realBatch(statements);
    });
    expect(await mergeTags(env.DB, { id: 'a', name: 'Alpha', name_key: 'alpha' },
      { id: 'b', name: 'Beta', name_key: 'beta' })).toBe(false);
    expect((await env.DB.prepare('SELECT id,name FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'a', name: 'Alpha' }, { id: 'c', name: 'Gamma' }]);
    // The unconditional DELETE used to cascade these away.
    expect((await env.DB.prepare('SELECT item_id,tag_id FROM item_tags').all()).results)
      .toEqual([{ item_id: 'i1', tag_id: 'a' }]);
    expect((await env.DB.prepare('SELECT alias_key,tag_id FROM tag_aliases ORDER BY alias_key').all()).results)
      .toEqual([{ alias_key: 'beta', tag_id: 'c' }, { alias_key: 'oldalpha', tag_id: 'a' }]);
  });
  it('reports tag_changed when an MCP merge target disappears before the batch', async () => {
    await tag('a', 'Alpha'); await tag('b', 'Beta'); await tag('c', 'Gamma');
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      await mergeTags(env.DB, { id: 'b', name: 'Beta', name_key: 'beta' },
        { id: 'c', name: 'Gamma', name_key: 'gamma' });
      return realBatch(statements);
    });
    await expect(renameTag(env.DB, 'a', 'Beta', false)).rejects.toThrow('tag_changed');
    expect((await env.DB.prepare('SELECT id FROM tags ORDER BY id').all()).results)
      .toEqual([{ id: 'a' }, { id: 'c' }]);
  });
});
