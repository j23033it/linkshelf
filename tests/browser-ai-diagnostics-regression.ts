// Via local Vite: await (await import('/tests/browser-ai-diagnostics-regression.ts')).runAiDiagnosticsRegression()
// Fixtures only: the fetch stub rejects every unexpected request.
import { h, render } from 'preact';
import { AiSettings } from '../src/client/ai-settings';
import { api } from '../src/client/api';
import { BUILTIN_PRICES, DEFAULT_MODEL } from '../src/server/ai/model';
import { strings as s } from '../src/client/strings';

export async function runAiDiagnosticsRegression(keep = false, width?: number) {
  const root = document.createElement('main'), originalFetch = window.fetch, originalConfirm = window.confirm;
  root.className = 'page settings-page'; document.body.appendChild(root);
  if (width) root.style.width = `${width}px`;
  const results: string[] = [], calls: string[] = [];
  let paused = true;
  let thinkingLevel: 'low' | 'medium' = 'low';
  let testAttempt = 0;
  const paths = ['usageMetadata.cost', 'usageMetadata.promptTokensDetails.secretTag'];
  const settings = () => ({
    ai_provider: 'google', ai_model: DEFAULT_MODEL, ai_thinking_level: thinkingLevel, ai_api_key_last4: '1234',
    daily_limit: 100, cost_limit_1h: 0.5, cost_limit_24h: 2, builtin_prices: BUILTIN_PRICES, price_overrides: [],
  });
  const usage = { calls: 2, estimated_cost: 0.004, input_tokens: 1289, output_tokens: 64, cached_input_tokens: 0, cache_write_tokens: 0, unknown_tokens: 0 };
  function check(value: unknown, label: string) { if (!value) throw new Error(label); results.push(label); }
  async function until(predicate: () => boolean) {
    for (let n = 0; n < 100; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
    throw new Error('AI settings regression UI timeout');
  }
  const button = (text: string, section: Element = root) => [...section.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;
  try {
    window.confirm = () => true;
    window.fetch = async (input, init) => {
      const path = String(input); calls.push(path);
      if (path === '/api/settings/ai' && (!init?.method || init.method === 'GET')) return Response.json(settings());
      if (path === '/api/settings/ai' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        check(Object.keys(body).join() === 'ai_thinking_level', 'mode update leaves limits unchanged');
        if (body.ai_thinking_level) thinkingLevel = body.ai_thinking_level;
        return Response.json({ ok: true });
      }
      if (path === '/api/settings/ai/usage') return Response.json({
        hour: usage, day: usage, today: 0, daily_limit: 100, ai_paused: paused,
        daily_limit_reached: false, pause_reason: paused ? 'usage_unrecognized' : null, unknown_usage_paths: paths,
      });
      if (path === '/api/settings/ai/resume' && init?.method === 'POST') { paused = false; return Response.json({ ok: true }); }
      if (path === '/api/settings/ai/test' && init?.method === 'POST') {
        testAttempt++;
        if (testAttempt === 1) return Response.json({ ok: true, reason: 'ok', http_status: 200, duration_ms: 432, unknown_usage_paths: [] });
        return Response.json({
          ok: false, error: 'usage_unrecognized', reason: 'usage_unrecognized', http_status: 200, duration_ms: 987,
          unknown_usage_paths: paths, content: 'private-body-canary', key: 'private-key-canary',
        }, { status: 502 });
      }
      throw new Error('Unexpected request');
    };
    render(h(AiSettings, { request: api }), root);
    await until(() => !!button(s.aiResume));
    check(!root.querySelector('input[type="number"]') && root.querySelectorAll('progress').length === 3, 'limits are read-only meters');
    check(root.textContent?.includes(paths[1]), 'paused usage displays unknown field paths');
    button(s.aiModeMedium).click();
    await until(() => button(s.aiModeMedium).getAttribute('aria-pressed') === 'true');
    check(root.textContent?.includes(s.aiModeMediumHint), 'mode switch updates thinking level');
    button(s.aiResume).click(); await until(() => !button(s.aiResume));
    check(calls.filter(p => p.endsWith('/resume')).length === 1, 'resume clears the pause once');
    const section = root.querySelector(`section[aria-label="${s.aiSettings}"]`)!;
    button(s.aiTest, section).click(); button(s.aiTest, section).click();
    await until(() => !!section.textContent?.includes('432 ms'));
    check(section.textContent?.includes(s.aiTestPassed) && section.textContent.includes('200') && section.textContent.includes('ok'), 'success displays reason, provider HTTP status and duration');
    check(calls.filter(p => p.endsWith('/test')).length === 1, 'busy lock prevents duplicate paid tests');
    await until(() => !button(s.aiTest, section).disabled);
    button(s.aiTest, section).click();
    await until(() => !!section.textContent?.includes('987 ms'));
    check(section.textContent?.includes(s.aiTestFailed) && section.textContent.includes('usage_unrecognized') && section.textContent.includes(paths[1]), 'non-2xx test diagnostics survive API error handling');
    check(!root.textContent?.includes('private-body-canary') && !root.textContent?.includes('private-key-canary'), 'provider bodies and keys stay out of the screen');
    check(root.scrollWidth <= root.clientWidth, 'diagnostics fit the container');
    return { viewport: innerWidth, container: root.clientWidth, results };
  } finally {
    window.fetch = originalFetch; window.confirm = originalConfirm;
    if (!keep) { render(null, root); root.remove(); }
  }
}
