// Run locally through Vite: await (await import('/tests/browser-regression.ts')).runBrowserRegression().
// All API responses here are fixtures. No Cloudflare or AI requests are made.
import { h, render } from 'preact';
import { App } from '../src/client/main';
import { strings as s } from '../src/client/strings';

export async function runBrowserRegression() {
  const root = document.getElementById('app')!, originalFetch = window.fetch, originalConfirm = window.confirm, originalNow = Date.now;
  const originalUA = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  const imageSource = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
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
    read_at: 1, favorited_at: null, addenda: [], linked_content: [], content_text: 'body', detail_summary: { points: ['point'], summary: 'summary' }, quoted_content: [], thread_partial: false });
  let slow = true, saved = false, failMetadata = '', metadataAttempts = 0, release!: () => void;
  const storageKey = 'linkshelf.resurfaceDay', stored = localStorage.getItem(storageKey);
  let daily = '', candidate = 'other-18', failExtras = false, holdRelated = false, releaseRelated: (() => void) | undefined;
  let hidden = false, paged = false, inserted = false;
  try {
    render(null, root); history.replaceState({}, '', '/');
    window.confirm = () => true;
    // Use the bundled icon for the HTTPS fixtures even on a plain HTTP dev server.
    Object.defineProperty(HTMLImageElement.prototype, 'src', { ...imageSource, set(value: string) {
      imageSource.set!.call(this, value.startsWith('https://fixtures.invalid/') ? '/icon.svg' : value);
    } });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    window.fetch = async (input, init) => {
      const path = String(input), method = init?.method ?? 'GET'; calls.push(method + ' ' + path);
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
      if (path === '/api/resurface') return failExtras ? json({}, 500) : json({ day: daily, item: daily ? item(candidate) : null });
      if (path.endsWith('/related')) {
        if (failExtras) return json({}, 500);
        if (holdRelated) {
          holdRelated = false;
          await new Promise<void>(resolve => { releaseRelated = resolve; });
          return json({ items: [item('stale')] });
        }
        return json({ items: daily ? [item('related-' + path.split('/')[3])] : [] });
      }
      if (path === '/api/auth/status') return json({ authenticated: true, setupRequired: false });
      if (path === '/api/settings/ai/usage') return json({ ai_paused: false });
      if (path === '/api/tags' || path === '/api/lists') {
        if (path === failMetadata && metadataAttempts++ === 0) return json({ error: 'not_found' }, 500);
        return json(path.endsWith('tags') ? [{ id: 't', name: 'tag', count: 1 }] : [{ id: 'l', name: 'list', icon: '📁', description: '', count: 1 }]);
      }
      if (path.startsWith('/api/items?')) {
        if (paged) {
          const offset = Number(new URL(path, location.origin).searchParams.get('cursor'));
          const rows = Array.from({ length: inserted ? 81 : 80 }, (_, n) => {
            const value = (inserted ? 81 : 80) - n;
            return { ...item(String(value)), created_at: value };
          });
          return json({ items: rows.slice(offset, offset + 20), next_cursor: rows.length > offset + 20 ? String(offset + 20) : null });
        }
        if (slow) { slow = false; await new Promise<void>(resolve => { release = resolve; }); return json({ items: [item('old')], next_cursor: null }); }
        return json({ items: [item(saved ? 'new' : 'old'), ...Array.from({ length: 29 }, (_, n) => item('other-' + n))], next_cursor: null });
      }
      if (path === '/api/items' && method === 'POST') { saved = true; return json({ id: 'new', duplicate: false }); }
      if (path.endsWith('/resummarize')) return json({ error: 'ai_admission_deferred' }, 409);
      if (method === 'DELETE') return json({ error: 'not_found' }, 500);
      if (path.startsWith('/api/items/')) return json({ ...item(path.split('/')[3]), image_urls: paged ? Array.from({ length: 5 }, (_, i) => 'https://fixtures.invalid/' + i) : [] });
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
    root.querySelectorAll<HTMLAnchorElement>('.item-card')[1].click();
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
    root.querySelectorAll<HTMLAnchorElement>('.item-card')[2].click();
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
    render(null, root); history.replaceState({}, '', '/'); paged = true; failMetadata = '';
    render(h(App, {}), root);
    const cards = () => root.querySelectorAll<HTMLElement>('.item-list .item-card');
    if (innerWidth >= 1024) {
      await until(() => cards().length === 20, 'initial desktop page');
      cards()[0].click();
      await until(() => !!root.querySelector('.image-grid'), 'desktop detail');
      const middle = root.querySelector<HTMLElement>('.browse')!;
      middle.scrollTop = middle.scrollHeight;
      const offset = middle.scrollTop;
      await until(() => cards().length === 40, 'desktop infinite scroll');
      check(offset > 0 && middle.scrollTop === offset, 'append leaves the off-screen selection alone');
      const before = calls.filter(call => call.startsWith('GET /api/items?')).length;
      hidden = true; document.dispatchEvent(new Event('visibilitychange'));
      hidden = false; document.dispatchEvent(new Event('visibilitychange'));
      await until(() => calls.filter(call => call.startsWith('GET /api/items?')).length >= before + 2 &&
        !!root.querySelector('.page-heading button:enabled'), 'desktop refresh finished');
      await pause();
      check(middle.scrollTop === offset, 'refresh leaves the off-screen selection alone');
      history.back();
      await until(() => !root.querySelector('.detail-pane'), 'desktop back');
    }
    for (const size of innerWidth >= 1024 ? [40, 60] : [20, 40, 60]) {
      await until(() => cards().length === size, 'page ' + size);
      if (size < 60) click(s.loadMore);
    }
    const list = root.querySelector<HTMLElement>('.browse')!;
    const anchor = cards()[43];
    list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top + 12;
    await pause();
    const top = anchor.getBoundingClientRect().top;
    anchor.click();
    await until(() => !!root.querySelector('.image-grid'), 'gallery');
    inserted = true;
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await until(() => cards().length === 80, 'refresh beyond the old last item');
    check(root.querySelectorAll('.image-grid button').length === 4, 'first four images');
    click(s.showImages(5));
    await until(() => root.querySelectorAll('.image-grid button').length === 5, 'all images');
    root.querySelector<HTMLButtonElement>('.image-grid button')!.click();
    await until(() => !!root.querySelector('.image-view[open]'), 'viewer');
    root.querySelector('.image-view')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await until(() => root.querySelector('.image-view span')?.textContent === '2 / 5', 'image navigation');
    root.querySelector<HTMLButtonElement>('.image-view button')!.click();
    await pause();
    click(s.next);
    await until(() => root.querySelector('.detail-content h1')?.textContent === '36', 'next detail');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' }));
    await until(() => root.querySelector('.detail-content h1')?.textContent === '37', 'previous detail');
    history.back();
    await until(() => !root.querySelector('.detail-pane'), 'one back');
    check(cards().length === 80 && Math.abs(anchor.getBoundingClientRect().top - top) < 2, 'return after 60 items keeps the visible card and offset');
    cards()[79].click();
    await until(() => cards().length === 81 && !!root.querySelector('.next-item:enabled'), 'prefetch at loaded boundary');
    click(s.next);
    await until(() => root.querySelector('.detail-content h1')?.textContent === '1', 'last page detail');
    check(!!root.querySelector('.next-item:disabled'), 'next is disabled at the real end');
    function remount() {
      render(null, root); history.replaceState({}, '', '/'); render(h(App, {}), root);
    }
    const featured = () => root.querySelector<HTMLElement>('.resurface .item-card');
    const related = () => root.querySelector<HTMLElement>('.related .item-card');
    const title = () => root.querySelector('.detail-content h1')?.textContent;
    paged = false; localStorage.removeItem(storageKey); remount();
    await until(() => cards().length === 30, 'recommendation fixtures');
    const home = root.querySelector<HTMLElement>('.browse')!;
    home.scrollTop = 720; await pause();
    const offset = cards()[9].getBoundingClientRect().top;
    daily = '2026-12-25';
    root.querySelector<HTMLButtonElement>('.page-heading button')!.click();
    await until(() => !!featured() && !!root.querySelector('.page-heading button:enabled'), 'daily arrival');
    await pause();
    check(Math.abs(cards()[9].getBoundingClientRect().top - offset) < 2, 'daily arrival keeps list position');
    check(featured()!.dataset.id === cards()[19].dataset.id && cards().length === 30, 'daily duplicate stays outside list');
    root.querySelector<HTMLButtonElement>('.resurface button')!.click(); await pause();
    check(!featured() && Math.abs(cards()[9].getBoundingClientRect().top - offset) < 2, 'daily dismissal keeps list position');
    remount(); await until(() => cards().length === 30, 'reload after dismissal'); await pause();
    check(!featured() && localStorage.getItem(storageKey) === daily, 'dismissal persists after reload');
    daily = '2026-12-26'; remount(); await until(() => !!featured() && cards().length === 30, 'new day');
    featured()!.click();
    await until(() => title() === 'other-18' && !!related(), 'daily detail');
    if (innerWidth >= 1024) {
      const requests = count('/api/resurface');
      candidate = 'other-17';
      root.querySelector<HTMLButtonElement>('.page-heading button')!.click();
      await until(() => count('/api/resurface') > requests && !!root.querySelector('.page-heading button:enabled'), 'refresh while selected');
      check(featured()?.dataset.id === 'other-18' && root.querySelector<HTMLElement>('.browse')!.scrollTop === 0,
        'desktop retains selected daily card through refresh without scrolling to duplicate');
    }
    history.back(); await until(() => !root.querySelector('.detail-pane'), 'back from daily');
    check(!featured(), 'opening hides daily on return');
    daily = '2026-12-27'; candidate = 'other-18'; remount();
    await until(() => !!featured() && cards().length === 30, 'daily duplicate ready');
    const scrolled = root.querySelector<HTMLElement>('.browse')!;
    scrolled.scrollTop = 700; await pause();
    const duplicate = cards()[19];
    scrolled.scrollTop += duplicate.getBoundingClientRect().top - scrolled.getBoundingClientRect().top - 80;
    await pause();
    const duplicateTop = duplicate.getBoundingClientRect().top;
    duplicate.click(); await until(() => title() === candidate, 'open normal duplicate');
    history.back(); await until(() => !root.querySelector('.detail-pane'), 'back from duplicate');
    check(!featured() && Math.abs(duplicate.getBoundingClientRect().top - duplicateTop) < 2, 'normal duplicate hides daily and retains position');
    daily = '2026-12-28'; remount();
    await until(() => !!featured() && cards().length === 30, 'daily at bottom');
    const bottom = root.querySelector<HTMLElement>('.browse')!;
    bottom.scrollTop = bottom.scrollHeight; await pause();
    const lastTop = cards()[29].getBoundingClientRect().top;
    root.querySelector<HTMLButtonElement>('.resurface button')!.click(); await pause();
    check(Math.abs(cards()[29].getBoundingClientRect().top - lastTop) < 2, 'dismissal at bottom compensates only once');
    holdRelated = true; cards()[0].click();
    await until(() => title() === 'new' && !!releaseRelated, 'detail independent of slow related');
    click(s.next); await until(() => related()?.dataset.id === 'related-other-0', 'next recommendations');
    releaseRelated!(); await pause();
    check(related()?.dataset.id === 'related-other-0', 'stale related response ignored');
    related()!.click(); await until(() => title() === 'related-other-0', 'related detail');
    history.back(); await until(() => title() === 'other-0' && !!root.querySelector('.next-item:enabled'), 'back from related');
    click(s.next); await until(() => title() === 'other-1', 'original next');
    history.back(); await until(() => !root.querySelector('.detail-pane'), 'back to home');
    check(location.pathname === '/', 'related pushes history and preserves original next');
    failExtras = true; remount(); await until(() => cards().length === 30, 'home despite failure');
    cards()[0].click(); await until(() => title() === 'new', 'detail despite failure'); await pause();
    check(!featured() && !related() && !root.querySelector('[role=alert]'), 'optional endpoints fail silently');
    return results;
  } finally {
    if (stored === null) localStorage.removeItem(storageKey); else localStorage.setItem(storageKey, stored);
    render(null, root); window.fetch = originalFetch; window.confirm = originalConfirm; Date.now = originalNow;
    Object.defineProperty(HTMLImageElement.prototype, 'src', imageSource);
    if (originalUA) Object.defineProperty(navigator, 'userAgent', originalUA); else Reflect.deleteProperty(navigator, 'userAgent');
    if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden); else Reflect.deleteProperty(document, 'hidden');
    history.replaceState({}, '', '/'); render(h(App, {}), root);
  }
}
