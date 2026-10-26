import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../extension/core.js';

const token = 'x'.repeat(43);
const localToken = 'l'.repeat(43);
const saved = { ok: true, id: 'item-id', duplicate: false };

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function background() {
  const state = { url: 'https://example.com/A', settings: { target: 'production', productionToken: token, localToken } };
  const chrome = {
    action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn(), setTitle: vi.fn() },
    i18n: { getMessage: (key: string) => key },
    storage: { local: { get: vi.fn(async () => ({ ...state.settings })) } },
    tabs: { query: vi.fn(async () => [{ url: state.url }]) },
    permissions: { contains: vi.fn(async () => true) },
    runtime: {
      id: 'fixture', getURL: (path: string) => `chrome-extension://fixture/${path}`,
      onMessage: { addListener: vi.fn() },
    },
    commands: { onCommand: { addListener: vi.fn() } },
  };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(saved, { status: 201 }));
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('fetch', fetcher);
  // Import the actual service worker with local Chrome/fetch mocks; no browser or network.
  const modulePath = '../extension/background.js';
  await import(modulePath);
  const listener = chrome.runtime.onMessage.addListener.mock.calls[0][0];
  const save = () => new Promise<Result>(resolve => {
    expect(listener({ type: 'save' }, { id: 'fixture', url: chrome.runtime.getURL('popup.html') }, resolve)).toBe(true);
  });
  return { state, chrome, fetcher, save };
}

describe('extension service worker save targets', () => {
  it('rejects tab B during tab A, coalesces repeated A, and allows B after A finishes', async () => {
    const { state, fetcher, save } = await background();
    let release!: (value: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = save();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    state.url = 'https://example.com/B';
    expect(await save()).toEqual({ state: 'error', reason: 'busy' });
    state.url = 'https://example.com/A';
    const repeated = save();
    await vi.advanceTimersByTimeAsync(0);
    release(Response.json(saved, { status: 201 }));
    expect(await first).toMatchObject({ state: 'success' });
    expect(await repeated).toEqual(await first);
    expect(fetcher).toHaveBeenCalledOnce();
    state.url = 'https://example.com/B';
    expect(await save()).toMatchObject({ state: 'success' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(init!.body as string).url))
      .toEqual(['https://example.com/A', 'https://example.com/B']);
  });

  it.each(['destination', 'token'])('does not share the result after changing the %s for the same URL', async change => {
    const { state, fetcher, save } = await background();
    let release!: (value: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = save();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    if (change === 'destination') state.settings.target = 'local';
    else state.settings.productionToken = 'n'.repeat(43);
    expect(await save()).toEqual({ state: 'error', reason: 'busy' });
    release(Response.json(saved, { status: 201 }));
    await first;
    expect(await save()).toMatchObject({ state: 'success' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toBe(change === 'destination'
      ? 'http://localhost:5173/api/ingest' : 'https://linkshelf.0030514.xyz/api/ingest');
    expect(fetcher.mock.calls[1][1]!.headers).toMatchObject({
      Authorization: `Bearer ${change === 'destination' ? localToken : 'n'.repeat(43)}`,
    });
  });

  it('captures the tab and settings before waiting for permission', async () => {
    const { state, chrome, fetcher, save } = await background();
    let permit!: (value: boolean) => void;
    chrome.permissions.contains.mockImplementationOnce(() => new Promise(resolve => { permit = resolve; }));
    const first = save();
    await vi.waitFor(() => expect(chrome.permissions.contains).toHaveBeenCalledOnce());
    state.url = 'https://example.com/B';
    state.settings.target = 'local';
    state.settings.productionToken = 'n'.repeat(43);
    expect(await save()).toEqual({ state: 'error', reason: 'busy' });
    permit(true);
    expect(await first).toMatchObject({ state: 'success' });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://linkshelf.0030514.xyz/api/ingest', expect.objectContaining({
      body: JSON.stringify({ url: 'https://example.com/A' }),
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
    }));
  });
});
