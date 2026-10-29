import { useEffect, useState } from 'preact/hooks';
import { strings as s } from './strings';
import { ApiError, useAction, type AiTestResult } from './api';
import { ErrorMessage } from './ui';
import type { Price, Provider } from '../server/ai/model';
import { DEFAULT_MODELS, GOOGLE_FREE_TIER_PRICE, PROVIDERS } from '../server/ai/model';
import type { ServiceSlot } from '../server/ai/store';

type Settings = { ai_provider: Provider | null; ai_model: string | null; ai_api_key_last4: string | null;
  ai_fallback_provider: Provider | null; ai_fallback_model: string | null; ai_fallback_api_key_last4: string | null;
  daily_limit: number; cost_limit_1h: number; cost_limit_24h: number;
  builtin_prices: Record<Provider, Record<string, Price>>; price_overrides: (Price & { provider: Provider; model: string })[] };
type WindowUsage = { calls: number; estimated_cost: number; input_tokens: number; output_tokens: number; cached_input_tokens: number; cache_write_tokens: number; unknown_tokens: number; fallback_operations: number };
type GoogleRate = { model: string; minute_requests: number; minute_input_tokens: number; day_requests: number; limits: { rpm: number; tpm: number; rpd: number } | null };
type Usage = { hour: WindowUsage; day: WindowUsage; today: number; daily_limit: number; ai_paused: boolean; daily_limit_reached: boolean; pause_reason: string | null; unknown_usage_paths: string[]; google_rate: GoogleRate[] };
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
const base = '/api/settings/ai';
const providerNames: Record<Provider, string> = { openai: 'OpenAI', google: 'Google', deepseek: 'DeepSeek', engy: 'engy' };
export function AiTestDetails({ result }: { result: AiTestResult }) {
  return <div class="muted" role="status" style={{ overflowWrap: 'anywhere' }}>
    <p>{result.ok ? s.aiTestPassed : s.aiTestFailed} · {s.aiTestReason}: {result.reason}
      {' · '}{s.aiTestHttpStatus}: {result.http_status ?? s.aiTestNoHttpResponse}
      {' · '}{s.aiTestDuration}: {result.duration_ms} ms</p>
    {result.unknown_usage_paths.length > 0 && <p>{s.aiUnknownUsageFields}: {result.unknown_usage_paths.join(', ')}</p>}
  </div>;
}
function Meter({ label, value, limit, money = true, format = String }: { label: string; value: number; limit: number | null; money?: boolean; format?: (value: number) => string }) {
  const display = limit === null ? `${format(value)} / ${s.aiRateUnknownLimit}`
    : money ? `$${value.toFixed(4)} / $${limit.toFixed(2)}` : `${format(value)} / ${format(limit)}`;
  return <div class="usage-row"><div><span>{label}</span><span class="muted">{display}</span></div>{limit !== null && <progress aria-label={label} max={limit || 1} value={Math.min(value, limit || 1)} />}</div>;
}
const formatTokens = (value: number) => value < 1000 ? String(value) : `${Number((value / 1000).toFixed(2))}K`;
function ServiceSettings({ slot, settings, usage, request, busy, run, reload, report }: {
  slot: ServiceSlot; settings: Settings; usage: Usage | null; request: Request; busy: boolean; run: (task: () => Promise<void>) => Promise<void>;
  reload: () => Promise<void>; report: (message: string) => void;
}) {
  const savedProvider = slot === 'primary' ? settings.ai_provider : settings.ai_fallback_provider;
  const savedModel = slot === 'primary' ? settings.ai_model : settings.ai_fallback_model;
  const last4 = slot === 'primary' ? settings.ai_api_key_last4 : settings.ai_fallback_api_key_last4;
  const [provider, setProvider] = useState<Provider | ''>(savedProvider ?? ''), [model, setModel] = useState(savedModel ?? '');
  const [key, setKey] = useState(''), [prices, setPrices] = useState(['', '', '', '']);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  useEffect(() => { setProvider(savedProvider ?? ''); setModel(savedModel ?? ''); setKey(''); setTestResult(null); }, [savedProvider, savedModel, last4]);
  useEffect(() => {
    const price = provider ? settings.price_overrides.find(p => p.provider === provider && p.model === model)
      ?? (provider === 'google' ? GOOGLE_FREE_TIER_PRICE : Object.hasOwn(settings.builtin_prices[provider], model) ? settings.builtin_prices[provider][model] : undefined) : undefined;
    setPrices(price ? [price.input_per_mtok, price.cached_input_per_mtok, price.cache_write_per_mtok, price.output_per_mtok].map(String) : ['', '', '', '']);
  }, [settings, provider, model]);
  const dirty = provider !== (savedProvider ?? '') || model !== (savedModel ?? '');
  const googleFreeTier = provider === 'google' && !settings.price_overrides.some(p => p.provider === provider && p.model === model);
  const rate = savedProvider === 'google' && !dirty && googleFreeTier ? usage?.google_rate?.find(entry => entry.model === savedModel) : undefined;
  const id = `ai-${slot}`, query = `?slot=${slot}`;
  const done = async () => { await reload(); report(s.saved); };
  return <section class="group" aria-label={slot === 'primary' ? s.aiPrimary : s.aiFallback}>
    <h3>{slot === 'primary' ? s.aiPrimary : s.aiFallback}</h3>
    <form onSubmit={event => { event.preventDefault(); void run(async () => {
      await request(base, 'PUT', slot === 'primary' ? { ai_provider: provider, ai_model: model }
        : { ai_fallback_provider: provider || null, ...(provider ? { ai_fallback_model: model } : {}) }); await done();
    }); }}><fieldset disabled={busy}>
      <label for={`${id}-provider`}>{s.aiProvider}</label><select id={`${id}-provider`} required={slot === 'primary'} value={provider} onChange={event => {
        const next = event.currentTarget.value as Provider | ''; setProvider(next); setModel(next ? DEFAULT_MODELS[next] : ''); setKey('');
      }}>
        {slot === 'fallback' && <option value="">{s.aiFallbackNone}</option>}
        {PROVIDERS.map(p => <option key={p} value={p}>{providerNames[p]}</option>)}
      </select>
      {rate && <><Meter label={s.aiRateRpm} value={rate.minute_requests} limit={rate.limits?.rpm ?? null} money={false} />
        <Meter label={s.aiRateTpm} value={rate.minute_input_tokens} limit={rate.limits?.tpm ?? null} money={false} format={formatTokens} />
        <Meter label={s.aiRateRpd} value={rate.day_requests} limit={rate.limits?.rpd ?? null} money={false} />
        <p class="muted">{s.aiRateNote}</p></>}
      {provider && <><label for={`${id}-model`}>{s.aiModel}</label><input id={`${id}-model`} required maxLength={200} value={model} onInput={event => setModel(event.currentTarget.value)} /></>}
      <button class="text-button" type="submit">{s.saveAiSettings}</button>
    </fieldset></form>
    {dirty && <p class="muted" role="status">{s.aiSaveServiceFirst}</p>}
    {provider && <><details class="settings-details"><summary>{s.aiKey}<span class="muted">{last4 ? `••••${last4}` : s.notIssued}</span></summary>
      <form onSubmit={event => { event.preventDefault(); void run(async () => {
        try { await request(`${base}/key${query}`, 'PUT', { key }); } finally { setKey(''); } await done();
      }); }}><fieldset disabled={busy || dirty}><label for={`${id}-key`}>{s.aiKey}</label><input id={`${id}-key`} type="password" autoComplete="off" required minLength={8} maxLength={4096} value={key} onInput={event => setKey(event.currentTarget.value)} />
        <div class="actions"><button type="submit">{s.saveAiKey}</button><button type="button" class="danger" disabled={!last4} onClick={() => void run(async () => { await request(`${base}/key${query}`, 'DELETE'); setKey(''); await done(); })}>{s.remove}</button></div>
      </fieldset></form></details>
      <button class="text-button" disabled={busy || dirty || !last4} onClick={() => { if (confirm(googleFreeTier ? s.confirmAiFreeTest : s.confirmAiTest)) void run(async () => {
        report(''); setTestResult(null);
        try { setTestResult(await request<AiTestResult>(`${base}/test${query}`, 'POST')); }
        catch (error) { if (error instanceof ApiError && error.aiTestResult) setTestResult(error.aiTestResult); throw error; }
        finally { await reload(); }
      }); }}>{s.aiTest}</button><p class="muted">{googleFreeTier ? s.aiGoogleFreeTestHint : s.aiTestHint}</p>
      {testResult && <AiTestDetails result={testResult} />}
      <details class="settings-details"><summary>{s.aiPrices}</summary><form onSubmit={event => { event.preventDefault(); void run(async () => {
        await request(`${base}/prices`, 'PUT', { provider, model, input_per_mtok: Number(prices[0]), cached_input_per_mtok: Number(prices[1]), cache_write_per_mtok: Number(prices[2]), output_per_mtok: Number(prices[3]) }); await done();
      }); }}><fieldset disabled={busy || dirty}><p class="muted">{providerNames[provider]} / {model}</p>
        {[s.aiInputPrice, s.aiCachePrice, s.aiWritePrice, s.aiOutputPrice].map((label, index) => <div key={index}>
          <label for={`${id}-price-${index}`}>{label}</label><input id={`${id}-price-${index}`} type="number" required min={index === 1 ? '0' : '0.001'} max={index === 1 ? prices[0] || undefined : undefined} step="any" value={prices[index]} onInput={event => { const value = event.currentTarget.value; setPrices(old => old.map((p, i) => i === index ? value : p)); }} />
        </div>)}<button type="submit">{s.saveAiPrice}</button>
      </fieldset></form></details></>}
  </section>;
}
export function AiSettings({ request }: { request: Request }) {
  const [settings, setSettings] = useState<Settings | null>(null), [usage, setUsage] = useState<Usage | null>(null);
  const [daily, setDaily] = useState('100'), [hour, setHour] = useState('0.5'), [day, setDay] = useState('2'), [message, setMessage] = useState('');
  const action = useAction(), { busy, run } = action;
  async function load() {
    const [next, used] = await Promise.all([request<Settings>(base), request<Usage>(`${base}/usage`)]);
    setSettings(next); setUsage(used); setDaily(String(next.daily_limit)); setHour(String(next.cost_limit_1h)); setDay(String(next.cost_limit_24h));
  }
  useEffect(() => { void run(load); }, []);
  return <div class="ai-settings" aria-busy={busy}>
    <h2 class="group-title">{s.aiSettings}</h2><p class="muted">{s.aiFallbackHint}</p>
    {!settings && <button disabled={busy} onClick={() => void run(load)}>{busy ? s.loading : s.retry}</button>}
    {settings && <>{(['primary', 'fallback'] as const).map(slot => <ServiceSettings key={slot} slot={slot} settings={settings} usage={usage} request={request} busy={busy} run={run} reload={load} report={setMessage} />)}
      <section class="group"><form onSubmit={event => { event.preventDefault(); void run(async () => {
        await request(base, 'PUT', { daily_limit: Number(daily), cost_limit_1h: Number(hour), cost_limit_24h: Number(day) }); await load(); setMessage(s.saved);
      }); }}><fieldset disabled={busy}>
        <label for="ai-daily">{s.aiDaily}</label><input id="ai-daily" type="number" required min="0" step="1" value={daily} onInput={event => setDaily(event.currentTarget.value)} />
        <label for="ai-hour">{s.aiHourLimit}</label><input id="ai-hour" type="number" required min="0" step="any" value={hour} onInput={event => setHour(event.currentTarget.value)} />
        <label for="ai-day">{s.aiDayLimit}</label><input id="ai-day" type="number" required min="0" step="any" value={day} onInput={event => setDay(event.currentTarget.value)} />
        <button type="submit">{s.saveAiSettings}</button>
      </fieldset></form></section></>}
    {settings && !usage && <button class="text-button" disabled={busy} onClick={() => void run(load)}>{s.retry}</button>}
    {settings && usage && <><h2 class="group-title">{s.aiUsage}</h2><section class="group">
      <Meter label={s.aiHour} value={usage.hour.estimated_cost} limit={settings.cost_limit_1h} /><Meter label={s.aiDay} value={usage.day.estimated_cost} limit={settings.cost_limit_24h} /><Meter label={s.aiToday} value={usage.today} limit={usage.daily_limit} money={false} />
      <p class="status-text" role="status">{usage.ai_paused ? s.aiPaused : usage.daily_limit_reached ? s.aiDailyReached : s.aiRunning}</p>
      {usage.pause_reason && <p class="muted">{s.pauseReason}: {s.errors[usage.pause_reason] ?? usage.pause_reason}</p>}
      {usage.unknown_usage_paths?.length > 0 && <p class="muted" style={{ overflowWrap: 'anywhere' }}>{s.aiUnknownUsageFields}: {usage.unknown_usage_paths.join(', ')}</p>}
      {usage.ai_paused && <button disabled={busy} onClick={() => { if (confirm(s.confirmResume)) void run(async () => { await request(`${base}/resume`, 'POST'); await load(); setMessage(s.aiResumeHint); }); }}>{s.aiResume}</button>}
      <p class="muted">{s.aiFallbackUsage}: {s.aiHour} {usage.hour.fallback_operations} / {s.aiDay} {usage.day.fallback_operations}</p>
      <details><summary>{s.aiTokenUsage}</summary><p class="muted">{s.aiHour}: {usage.hour.calls} {s.aiCalls} · {usage.hour.input_tokens} / {usage.hour.cached_input_tokens} / {usage.hour.cache_write_tokens} / {usage.hour.output_tokens} / {usage.hour.unknown_tokens}</p><p class="muted">{s.aiDay}: {usage.day.calls} {s.aiCalls} · {usage.day.input_tokens} / {usage.day.cached_input_tokens} / {usage.day.cache_write_tokens} / {usage.day.output_tokens} / {usage.day.unknown_tokens}</p></details>
      <button class="text-button" disabled={busy} onClick={() => void run(load)}>{s.retry}</button>
    </section></>}
    <ErrorMessage error={action.error} />{message && <p class="message" role="status">{message}</p>}
  </div>;
}
