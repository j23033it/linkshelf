// Run locally through Vite: await (await import('/tests/browser-regression.ts')).runBrowserRegression().
// All API responses here are fixtures. No Cloudflare or AI requests are made.
import { h, render } from 'preact';
import { App } from '../src/client/main';
import { strings as s } from '../src/client/strings';

export async function runBrowserRegression() {
  const root = document.getElementById('app')!, originalFetch = window.fetch, originalConfirm = window.confirm, originalNow = Date.now;
  const originalUA = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  const results: string[] = [], calls: string[] = [];
  const pause = () => new Promise(resolve => setTimeout(resolve, 20));
  async function until(check: () => boolean, label: string) { for (let n = 0; n < 150; n++) { if (check()) return; await pause(); } throw new Error(label); }
  function check(value: unknown, label: string) { if (!value) throw new Error(label); results.push(label); }
  function click(text: string, selector = 'button') {
    const el = [...root.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent?.trim() === text);
    if (!el) throw new Error('missing control: ' + text); el.click();
  }
  const count = (path: string) => calls.filter(call => call === 'GET ' + path).length;
  const item = (id: string) => ({ id, kind: 'x', title_summary: id, source_title: 'source', author: 'author', canonical_url: 'https://x.com/i/status/123', url: 'https://x.com/author/status/123',
    created_at: 100, status: 'done', error: null, fetch_status: 'done', fetch_error: null, tags: [], lists: [], published_at: null,
    content_text: 'body', detail_summary: { points: ['point'], summary: 'summary' }, quoted_content: [], thread_partial: false });
  let slow = true, saved = false, failMetadata = '', metadataAttempts = 0, release!: () => void;
  let hidden = false;
  try {
    render(null, root); history.replaceState({}, '', '/');
    window.confirm = () => true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    window.fetch = async (input, init) => {
      const path = String(input), method = init?.method ?? 'GET'; calls.push(method + ' ' + path);
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
      if (path === '/api/auth/status') return json({ authenticated: true, setupRequired: false });
      if (path === '/api/settings/ai/usage') return json({ ai_paused: false });
      if (path === '/api/tags' || path === '/api/lists') {
        if (path === failMetadata && metadataAttempts++ === 0) return json({ error: 'not_found' }, 500);
        return json(path.endsWith('tags') ? [{ id: 't', name: 'tag', count: 1 }] : [{ id: 'l', name: 'list', icon: '📁', description: '', count: 1 }]);
      }
      if (path.startsWith('/api/items?')) {
        if (slow) { slow = false; await new Promise<void>(resolve => { release = resolve; }); return json({ items: [item('old')], next_cursor: null }); }
        return json({ items: [item(saved ? 'new' : 'old'), ...Array.from({ length: 29 }, (_, n) => item('other-' + n))], next_cursor: null });
      }
      if (path === '/api/items' && method === 'POST') { saved = true; return json({ id: 'new', duplicate: false }); }
      if (path.endsWith('/resummarize')) return json({ error: 'ai_admission_deferred' }, 409);
      if (method === 'DELETE') return json({ error: 'not_found' }, 500);
      if (path.startsWith('/api/items/')) return json(item(path.split('/')[3]));
      throw new Error('Unexpected request: ' + method + ' ' + path);
    };
    render(h(App, {}), root);
    await until(() => !!release && count('/api/lists') === 1, 'initial read');
    root.querySelector<HTMLButtonElement>('.sidebar-save')!.click();
    await until(() => !!root.querySelector('dialog[open]'), 'save dialog');
    const url = root.querySelector<HTMLInputElement>('#save-url')!; url.value = 'https://example.com/new'; url.dispatchEvent(new Event('input', { bubbles: true }));
    root.querySelector<HTMLFormElement>('dialog form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await until(() => root.querySelector('.item-title')?.textContent === 'new', 'latest saved list');
    release(); await pause();
    check(root.querySelector('.item-title')?.textContent === 'new' && !root.querySelector('.load-more'), 'slow initial response cannot overwrite saved items or leave loading stuck');
    check(count('/api/tags') === 2 && count('/api/lists') === 2, 'classification fetched once on start and once on change');
    root.querySelector<HTMLAnchorElement>('.item-card')!.click();
    await until(() => root.querySelector('.detail-content h1')?.textContent === 'new', 'detail');
    root.querySelector<HTMLAnchorElement>('.item-card:nth-child(2)')!.click();
    await until(() => root.querySelector('.detail-content h1')?.textContent === 'other-0', 'second detail');
    check(count('/api/tags') === 2 && count('/api/lists') === 2, 'selecting details does not recount classifications');
    const back = root.querySelector<HTMLElement>('.detail-back')!;
    check((getComputedStyle(back).display === 'none') === (innerWidth >= 1024), 'detail back button follows the 1024px breakpoint');
    root.querySelector<HTMLElement>('.item-menu summary')!.click(); click(s.resummarize);
    await until(() => root.querySelector('[role=alert]')?.textContent === s.errors.ai_admission_deferred, 'resummary error');
    check(true, 'resummary failure is visible in detail');
    root.querySelector<HTMLElement>('.item-menu summary')!.click(); click(s.remove);
    await until(() => root.querySelector('[role=alert]')?.textContent === s.errors.not_found, 'delete error');
    check(true, 'delete failure is visible in detail');
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'iPhone' });
    root.querySelector<HTMLAnchorElement>('.item-card:nth-child(3)')!.click();
    await until(() => root.querySelector('.open-button')?.textContent === s.openX, 'iPhone link');
    check(root.querySelector<HTMLAnchorElement>('.open-button')?.href === 'https://x.com/i/status/123', 'F-33 retains the HTTPS universal link');
    const before = count('/api/tags');
    hidden = true; document.dispatchEvent(new Event('visibilitychange')); hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    await until(() => count('/api/tags') === before + 1, 'visible refresh'); await pause();
    check(count('/api/tags') === before + 1, 'return to visible refreshes once');
    // Reopen a different cached page after 60 seconds, with no polling timer.
    click(s.home, '.sidebar nav a'); await until(() => location.pathname === '/', 'home route'); await pause();
    const pane = root.querySelector<HTMLElement>('.browse')!; pane.scrollTop = 300;
    click(s.tags, '.sidebar nav a'); await until(() => location.pathname === '/tags', 'tags route'); await pause();
    const freshCount = count('/api/tags');
    Date.now = () => originalNow() + 61_000;
    click(s.home, '.sidebar nav a');
    await until(() => count('/api/tags') === freshCount + 1 && root.querySelector('.item-title')?.textContent === 'new', 'stale reopen');
    await pause(); check(root.querySelector<HTMLElement>('.browse')!.scrollTop === 300, 'stale reopening refreshes data and preserves scroll');
    Date.now = originalNow;
    for (const path of ['/api/tags', '/api/lists']) {
      render(null, root); history.replaceState({}, '', '/'); calls.length = 0; failMetadata = path; metadataAttempts = 0;
      render(h(App, {}), root);
      await until(() => !!root.querySelector('[role=alert]'), 'metadata failure');
      await until(() => !root.querySelector<HTMLButtonElement>('.page-heading button')!.disabled, 'retry enabled');
      root.querySelector<HTMLButtonElement>('.page-heading button')!.click();
      await until(() => !root.querySelector('[role=alert]') && count('/api/tags') === 2 && count('/api/lists') === 2, 'metadata recovery');
      check(true, path + ' failure recovers through the shared refresh button');
    }
    return results;
  } finally {
    render(null, root); window.fetch = originalFetch; window.confirm = originalConfirm; Date.now = originalNow;
    if (originalUA) Object.defineProperty(navigator, 'userAgent', originalUA); else Reflect.deleteProperty(navigator, 'userAgent');
    if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden); else Reflect.deleteProperty(document, 'hidden');
    history.replaceState({}, '', '/'); render(h(App, {}), root);
  }
}
