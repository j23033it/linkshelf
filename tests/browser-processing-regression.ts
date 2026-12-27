// Run locally through Vite: await (await import('/tests/browser-processing-regression.ts')).runProcessingRegression().
// All API responses are fixtures; no Cloudflare or AI calls are made.
import { h, render } from 'preact';
import { Detail } from '../src/client/detail';
import { Browse } from '../src/client/browse';
import { strings as s } from '../src/client/strings';

export async function runProcessingRegression() {
  const root = document.createElement('div'), originalFetch = window.fetch;
  root.style.width = '100%'; document.body.appendChild(root);
  const results: string[] = [];
  async function until(check: () => boolean) {
    for (let n = 0; n < 100; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error('Timed out waiting for processing regression UI');
  }
  function check(value: unknown, label: string) { if (!value) throw new Error(label); results.push(label); }
  const noop = () => {};
  try {
    for (const [n, fetchStatus] of ['failed', 'done'].entries()) {
      const id = 'error-' + n;
      window.fetch = async input => {
        if (String(input) !== '/api/items/' + id) throw new Error('Unexpected request: ' + input);
        return new Response(JSON.stringify({ id, kind: 'web', title_summary: id, source_title: 'title', author: null,
          canonical_url: 'https://example.com', url: 'https://example.com', created_at: 100, status: 'failed',
          error: 'future_ai_failure', fetch_status: fetchStatus, fetch_error: 'future_fetch_failure', tags: [], lists: [],
          content_text: '', detail_summary: null, quoted_content: [], thread_partial: false, published_at: null,
          read_at: 100, favorited_at: null }));
      };
      render(h(Detail, { id, back: noop, navigate: noop, changed: noop, removed: noop, revision: 0, lists: [], patched: noop }), root);
      await until(() => root.querySelector('h1')?.textContent === id);
      const text = root.textContent!;
      check(text.includes(s.fetchErrorFallback) && text.includes(s.aiErrorFallback)
        && !text.includes('future_fetch_failure') && !text.includes('future_ai_failure'), 'generic processing errors with fetch_status=' + fetchStatus);
    }
    render(null, root);
    const description = 'AI が振り分けるための長い説明です。Web 開発、データベース、運用に関する記事を集めます。'.repeat(12);
    render(h(Browse, { url: '/lists', order: 'newest', archive: () => {}, star: () => {}, busyIds: new Set<string>(), archiveRevision: 0, switching: null, notice: false, changeOrder: noop, selected: null, usage: null, navigate: noop, revision: 0, changed: noop,
      cache: new Map(), tags: [], lists: [{ id: 'list', name: 'list', icon: '📁', description, count: 1 }],
      metadataError: '', refreshing: false, refresh: noop, overlay: new Map(), overlayRevision: 0, removed: new Set<string>(), itemsRemoved: noop, refreshCounts: noop }), root);
    await until(() => !!root.querySelector('.list-description'));
    const el = root.querySelector<HTMLElement>('.list-description')!, style = getComputedStyle(el);
    check(style.webkitLineClamp === '2' && el.clientHeight <= parseFloat(style.lineHeight) * 2 + 1
      && el.scrollHeight > el.clientHeight, 'list description is limited to two lines');
    root.querySelector<HTMLButtonElement>('.list-row button')!.click();
    await until(() => !!root.querySelector('dialog[open]'));
    check(root.querySelector<HTMLTextAreaElement>('#list-description')!.value === description, 'list editor retains full description');
    return { width: innerWidth, results };
  } finally {
    render(null, root); root.remove(); window.fetch = originalFetch;
  }
}
