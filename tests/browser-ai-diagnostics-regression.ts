// Via local Vite: await (await import('/tests/browser-ai-diagnostics-regression.ts')).runAiDiagnosticsRegression()
// Fixtures only: the fetch stub rejects every unexpected request.
import { h, render } from 'preact';
import { AiSettings } from '../src/client/ai-settings';
import { api } from '../src/client/api';
import { BUILTIN_PRICES } from '../src/server/ai/model';
import { strings as s } from '../src/client/strings';

export async function runAiDiagnosticsRegression(keep = false, width?: number) {
  const root = document.createElement('main'), originalFetch = window.fetch, originalConfirm = window.confirm;
  root.className = 'page'; document.body.appendChild(root);
  if (width) root.style.width = `${width}px`;
  const results: string[] = [], calls: string[] = [];
  let paused = true;
  const paths = ['usage.cost', 'usage.prompt_tokens_details.audio_tokens'];
  const settings = { ai_provider: 'google', ai_model: 'gemini-3.1-flash-lite', ai_api_key_last4: '1234',
    ai_fallback_provider: 'engy', ai_fallback_model: 'deepseek-v4.1-flash-1017', ai_fallback_api_key_last4: '5678',
    daily_limit: 100, cost_limit_1h: 0.5, cost_limit_24h: 2, builtin_prices: BUILTIN_PRICES, price_overrides: [] };
  const usage = { calls: 2, estimated_cost: 0.004, input_tokens: 1289, output_tokens: 64, cached_input_tokens: 0, cache_write_tokens: 0, unknown_tokens: 0, fallback_operations: 0 };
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
      if (path === '/api/settings/ai') return Response.json(settings);
      if (path === '/api/settings/ai/usage') return Response.json({ hour: usage, day: usage, today: 0, daily_limit: 100, ai_paused: paused,
        daily_limit_reached: false, pause_reason: paused ? 'usage_unrecognized' : null, unknown_usage_paths: paths,
        google_rate: [{ model: settings.ai_model, minute_requests: 1, minute_input_tokens: 1250, day_requests: 6, limits: { rpm: 15, tpm: 250000, rpd: 500 } }] });
      if (path === '/api/settings/ai/resume' && init?.method === 'POST') { paused = false; return Response.json({ ok: true }); }
      if (path === '/api/settings/ai/test?slot=primary') return Response.json({ ok: true, reason: 'ok', http_status: 200, duration_ms: 432, unknown_usage_paths: [] });
      if (path === '/api/settings/ai/test?slot=fallback') return Response.json({ ok: false, error: 'usage_unrecognized', reason: 'usage_unrecognized', http_status: 200, duration_ms: 987,
        unknown_usage_paths: paths, content: 'private-body-canary', key: 'private-key-canary' }, { status: 502 });
      throw new Error('Unexpected request');
    };
    render(h(AiSettings, { request: api }), root);
    await until(() => !!button(s.aiResume));
    check(root.textContent?.includes(paths[1]), 'paused usage displays unknown field paths');
    check(root.textContent?.includes(s.aiRateRpm) && root.textContent.includes('1 / 15') && root.textContent.includes('1.25K / 250K')
      && root.textContent.includes('6 / 500') && root.textContent.includes(s.aiRateNote), 'Google rate usage and reset note are visible');
    button(s.aiResume).click(); await until(() => !button(s.aiResume));
    check(calls.filter(p => p.endsWith('/resume')).length === 1, 'resume clears the pause once');
    const primary = root.querySelector(`section[aria-label="${s.aiPrimary}"]`)!;
    button(s.aiTest, primary).click(); button(s.aiTest, primary).click();
    await until(() => !!primary.textContent?.includes('432 ms'));
    check(primary.textContent?.includes(s.aiTestPassed) && primary.textContent.includes('200') && primary.textContent.includes('ok'), 'success displays reason, provider HTTP status and duration');
    check(calls.filter(p => p.includes('/test?slot=primary')).length === 1, 'busy lock prevents duplicate paid tests');
    const fallback = root.querySelector(`section[aria-label="${s.aiFallback}"]`)!;
    await until(() => !button(s.aiTest, fallback).disabled);
    button(s.aiTest, fallback).click();
    await until(() => !!fallback.textContent?.includes('987 ms'));
    check(fallback.textContent?.includes(s.aiTestFailed) && fallback.textContent.includes('usage_unrecognized') && fallback.textContent.includes(paths[1]), 'non-2xx test diagnostics survive API error handling');
    check(!root.textContent?.includes('private-body-canary') && !root.textContent?.includes('private-key-canary'), 'provider bodies and keys stay out of the screen');
    check(root.scrollWidth <= root.clientWidth, 'diagnostics fit the container');
    return { viewport: innerWidth, container: root.clientWidth, results };
  } finally {
    window.fetch = originalFetch; window.confirm = originalConfirm;
    if (!keep) { render(null, root); root.remove(); }
  }
}
