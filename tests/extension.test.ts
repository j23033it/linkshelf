import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BADGE_DURATION_MS, REQUEST_TIMEOUT_MS, TARGETS, badgeState, connection,
  createBadgePresenter, interpretResponse, pageError, saveCurrentTab, singleFlight,
} from '../extension/core.js';

const token = 'x'.repeat(43);
const saved = { ok: true, id: 'item-id', duplicate: false };
function dependencies() {
  return {
    readSettings: vi.fn(async (): Promise<Record<string, unknown>> => ({ productionToken: token })),
    currentTab: vi.fn(async (): Promise<{ url?: string } | undefined> => ({ url: 'https://example.com/?q=hello!#here' })),
    hasPermission: vi.fn(async () => true),
    fetcher: vi.fn<typeof fetch>(async () => Response.json(saved, { status: 201 })),
  };
}
afterEach(() => { vi.useRealTimers(); });

describe('extension saving without browser APIs', () => {
  it.each(['chrome://extensions', 'chrome-extension://abc/popup.html', 'file:///C:/a', 'data:text/html,hi', 'javascript:alert(1)', 'about:blank', '', undefined, 'not a URL'])('rejects unsupported page %s', value => {
    expect(pageError(value)).toBe('invalid_page');
  });
  it('accepts HTTP(S), preserves punctuation, rejects embedded credentials', () => {
    expect(pageError('https://example.com/?q=hello!#here')).toBeNull();
    expect(pageError('http://example.com/')).toBeNull();
    expect(pageError('https://user:secret@example.com')).toBe('credentials_url');
  });
  it('selects only fixed destinations and separate tokens; corrupt settings fail closed', () => {
    expect(connection({ productionToken: 'p', localToken: 'l' })).toMatchObject({ origin: TARGETS.production, token: 'p' });
    expect(connection({ target: 'local', productionToken: 'p', localToken: 'l' })).toMatchObject({ origin: TARGETS.local, token: 'l' });
    expect(connection({ target: 'https://evil.example' })).toBeNull();
    expect(connection({ target: '__proto__' })).toBeNull();
  });
  it('sends one JSON URL with Bearer and no cookies/redirects, and distinguishes 201/200', async () => {
    const deps = dependencies();
    expect(await saveCurrentTab(deps)).toMatchObject({ state: 'success', id: saved.id, origin: TARGETS.production });
    expect(deps.fetcher).toHaveBeenCalledOnce();
    expect(deps.fetcher).toHaveBeenCalledWith(`${TARGETS.production}/api/ingest`, expect.objectContaining({
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/?q=hello!#here' }),
    }));
    deps.fetcher.mockResolvedValueOnce(Response.json({ ...saved, duplicate: true }, { status: 200 }));
    expect(await saveCurrentTab(deps)).toMatchObject({ state: 'duplicate', id: saved.id });
  });
  it('never substitutes the production token when a local token is missing', async () => {
    const deps = dependencies();
    deps.readSettings.mockResolvedValue({ target: 'local', productionToken: token });
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'missing_token' });
    expect(deps.fetcher).not.toHaveBeenCalled();
    deps.readSettings.mockResolvedValue({ target: 'local', localToken: token });
    await saveCurrentTab(deps);
    expect(deps.hasPermission).toHaveBeenCalledWith('http://localhost:5173/*');
    expect(deps.fetcher.mock.calls[0][0]).toBe('http://localhost:5173/api/ingest');
  });
  it('stops before a request for missing/invalid token, denied permission or unsupported page', async () => {
    const deps = dependencies();
    deps.readSettings.mockResolvedValueOnce({});
    expect(await saveCurrentTab(deps)).toMatchObject({ state: 'error', reason: 'missing_token' });
    deps.readSettings.mockResolvedValueOnce({ productionToken: 'Bearer token' });
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'invalid_token' });
    deps.readSettings.mockResolvedValueOnce({ target: 'corrupted' });
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'invalid_target' });
    deps.hasPermission.mockResolvedValueOnce(false);
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'permission_required' });
    deps.currentTab.mockResolvedValueOnce({ url: 'file:///a' });
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'invalid_page' });
    deps.currentTab.mockResolvedValueOnce(undefined);
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'invalid_page' });
    expect(deps.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    [401, { error: 'unauthorized' }, 'unauthorized'], [403, { error: 'token_scope_forbidden' }, 'token_scope_forbidden'],
    [400, { error: 'invalid_url' }, 'invalid_url'], [413, { error: 'body_too_large' }, 'body_too_large'],
    [500, { error: 'internal_error' }, 'internal_error'], [429, { error: 'anything untrusted' }, 'http_error'],
    [502, undefined, 'http_error'], [202, saved, 'http_error'],
  ])('interprets error HTTP %s without trusting arbitrary server text', (status, body, reason) => {
    expect(interpretResponse(status as number, body)).toEqual({ state: 'error', reason, status });
  });
  it.each([undefined, { ...saved, ok: false }, { ...saved, id: '../settings' }, { ...saved, id: '' }, { ...saved, duplicate: true }, { ...saved, duplicate: undefined }])('rejects malformed success %s', body => {
    expect(interpretResponse(201, body)).toMatchObject({ reason: 'invalid_response' });
  });
  it('does not treat a 200 response with duplicate=false as a new save', () => {
    expect(interpretResponse(200, saved)).toMatchObject({ reason: 'invalid_response' });
  });
  it('handles malformed JSON and transport failure without retrying', async () => {
    const deps = dependencies();
    deps.fetcher.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));
    expect(await saveCurrentTab(deps)).toMatchObject({ state: 'error', reason: 'http_error', status: 502 });
    deps.fetcher.mockResolvedValueOnce(new Response('bad json', { status: 201 }));
    expect(await saveCurrentTab(deps)).toMatchObject({ reason: 'invalid_response' });
    deps.fetcher.mockRejectedValueOnce(new Error('secret must not appear'));
    expect(await saveCurrentTab(deps)).toEqual({ state: 'error', reason: 'network' });
    expect(deps.fetcher).toHaveBeenCalledTimes(3);
  });
  it('aborts after a bounded wait and sends no retry', async () => {
    vi.useFakeTimers();
    const deps = dependencies();
    deps.fetcher.mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const result = saveCurrentTab(deps);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await result).toEqual({ state: 'error', reason: 'timeout' });
    expect(deps.fetcher).toHaveBeenCalledOnce();
  });
  it('times out while receiving the response body without retrying', async () => {
    vi.useFakeTimers();
    const deps = dependencies();
    deps.fetcher.mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":'));
        init!.signal!.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
      },
    }), { status: 201 }));
    const result = saveCurrentTab(deps);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await result).toEqual({ state: 'error', reason: 'timeout' });
    expect(deps.fetcher).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([new TypeError('body connection lost'), new DOMException('body interrupted', 'AbortError')])(
    'classifies body transport failure as network failure: %s', async error => {
      const deps = dependencies();
      deps.fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.error(error); },
      }), { status: 201 }));
      expect(await saveCurrentTab(deps)).toEqual({ state: 'error', reason: 'network' });
      expect(deps.fetcher).toHaveBeenCalledOnce();
    },
  );
  it('coalesces rapid popup and command saves, releasing the lock after completion', async () => {
    const deps = dependencies();
    let release!: (value: Response) => void;
    deps.fetcher.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const save = singleFlight(() => saveCurrentTab(deps));
    const first = save('same-target'), repeated = Array.from({ length: 20 }, () => save('same-target'));
    expect(repeated.every(value => value === first)).toBe(true);
    await vi.waitFor(() => expect(deps.fetcher).toHaveBeenCalledOnce());
    release(Response.json(saved, { status: 201 }));
    expect(await first).toMatchObject({ state: 'success' });
    await Promise.all(repeated);
    await save('same-target');
    expect(deps.fetcher).toHaveBeenCalledTimes(2);
  });
  it('releases the lock on exceptions', async () => {
    const task = vi.fn().mockRejectedValueOnce(new Error('storage error')).mockResolvedValue('ok');
    const run = singleFlight(task);
    await expect(run('target')).rejects.toThrow('storage error');
    expect(await run('target')).toBe('ok');
  });
  it('rejects another target without joining or sending, then releases the lock for it', async () => {
    let release!: (value: string) => void;
    const task = vi.fn((value: string) => new Promise<string>(resolve => { release = resolve; }));
    const run = singleFlight(task);
    const first = run('A', 'first');
    expect(await run('B', 'second')).toEqual({ state: 'error', reason: 'busy' });
    expect(run('A', 'first')).toBe(first);
    expect(task).toHaveBeenCalledExactlyOnceWith('first');
    release('saved A');
    expect(await first).toBe('saved A');
    const second = run('B', 'second');
    await Promise.resolve();
    release('saved B');
    expect(await second).toBe('saved B');
    expect(task).toHaveBeenCalledTimes(2);
  });
});

describe('badge state and lifetime', () => {
  it('gives success, duplicate and error distinct symbols and clears after four seconds', async () => {
    vi.useFakeTimers();
    expect(new Set(['success', 'duplicate', 'error'].map(state => badgeState(state).textKey)).size).toBe(3);
    const write = vi.fn(async () => {}), show = createBadgePresenter({ write });
    await show('success', 'saved');
    expect(write).toHaveBeenLastCalledWith(badgeState('success'), 'saved');
    await vi.advanceTimersByTimeAsync(BADGE_DURATION_MS);
    expect(write).toHaveBeenLastCalledWith(badgeState('idle'), '');
  });
  it('a previous timer cannot clear a pending request or a newer badge', async () => {
    vi.useFakeTimers();
    const write = vi.fn(async () => {}), show = createBadgePresenter({ write });
    await show('success', 'one');
    await vi.advanceTimersByTimeAsync(2000);
    await show('pending', 'waiting');
    await vi.advanceTimersByTimeAsync(BADGE_DURATION_MS);
    expect(write).toHaveBeenLastCalledWith(badgeState('pending'), 'waiting');
    await show('duplicate', 'two');
    await vi.advanceTimersByTimeAsync(3000);
    expect(write).toHaveBeenLastCalledWith(badgeState('duplicate'), 'two');
    await show('error', 'three');
    await vi.advanceTimersByTimeAsync(2000);
    expect(write).toHaveBeenLastCalledWith(badgeState('error'), 'three');
    await vi.advanceTimersByTimeAsync(2000);
    expect(write).toHaveBeenLastCalledWith(badgeState('idle'), '');
  });
});
