import { useEffect, useState } from 'preact/hooks';
import { strings as s } from './strings';
import type { Price, Provider } from '../server/ai/model';
import { DEFAULT_MODELS } from '../server/ai/model';

type Settings = { ai_provider: Provider | null; ai_model: string | null; ai_api_key_last4: string | null;
  daily_limit: number; cost_limit_1h: number; cost_limit_24h: number;
  builtin_prices: Record<Provider, Record<string, Price>>; price_overrides: (Price & { provider: Provider; model: string })[] };
type WindowUsage = { calls: number; estimated_cost: number; input_tokens: number; output_tokens: number; cached_input_tokens: number; cache_write_tokens: number; unknown_tokens: number };
type Usage = { hour: WindowUsage; day: WindowUsage;
  today: number; daily_limit: number; ai_paused: boolean; daily_limit_reached: boolean };
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
export function AiSettings({ request }: { request: Request }) {
  const [settings, setSettings] = useState<Settings | null>(null), [usage, setUsage] = useState<Usage | null>(null);
  const [provider, setProvider] = useState<Provider>('openai'), [model, setModel] = useState(DEFAULT_MODELS.openai);
  const [daily, setDaily] = useState('100'), [hour, setHour] = useState('0.5'), [day, setDay] = useState('2');
  const [key, setKey] = useState(''), [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState(false);
  const [inputPrice, setInputPrice] = useState(''), [cachePrice, setCachePrice] = useState(''), [outputPrice, setOutputPrice] = useState('');
  const [writePrice, setWritePrice] = useState('');
  const base = '/api/settings/ai';
  async function load() {
    const [next, used] = await Promise.all([request<Settings>(base), request<Usage>(`${base}/usage`)]);
    setSettings(next); setUsage(used); setProvider(next.ai_provider ?? 'openai'); setModel(next.ai_model ?? DEFAULT_MODELS.openai);
    setDaily(String(next.daily_limit)); setHour(String(next.cost_limit_1h)); setDay(String(next.cost_limit_24h));
  }
  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setMessage(''); setError(false);
    try { await task(); } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      setMessage(s.errors[code] ?? s.error); setError(true);
    } finally { setBusy(false); }
  }
  useEffect(() => { void run(load); }, []);
  useEffect(() => {
    const price = settings?.price_overrides.find(price => price.provider === provider && price.model === model)
      ?? (settings && Object.hasOwn(settings.builtin_prices[provider], model) ? settings.builtin_prices[provider][model] : undefined);
    setInputPrice(price ? String(price.input_per_mtok) : ''); setCachePrice(price ? String(price.cached_input_per_mtok) : '');
    setOutputPrice(price ? String(price.output_per_mtok) : '');
    setWritePrice(price ? String(price.cache_write_per_mtok) : '');
  }, [settings, provider, model]);
  return <section class="card" aria-busy={busy}>
    <h2>{s.aiSettings}</h2>
    {!settings && <button disabled={busy} onClick={() => void run(load)}>{busy ? s.loading : s.retry}</button>}
    {settings && <>
      <form onSubmit={event => { event.preventDefault(); void run(async () => {
        await request(base, 'PUT', { ai_provider: provider, ai_model: model, daily_limit: Number(daily), cost_limit_1h: Number(hour), cost_limit_24h: Number(day) });
        await load(); setMessage(s.saved);
      }); }}>
        <fieldset disabled={busy}>
          <label for="ai-provider">{s.aiProvider}</label>
          <select id="ai-provider" value={provider} onChange={event => { const p = event.currentTarget.value as Provider; setProvider(p); setModel(DEFAULT_MODELS[p]); setKey(''); }}>
            <option value="openai">OpenAI</option><option value="google">Google</option><option value="deepseek">DeepSeek</option>
          </select>
          {provider === 'google' && <p>{s.aiGoogleUnverified}</p>}
          <label for="ai-model">{s.aiModel}</label><input id="ai-model" required maxLength={200} value={model} onInput={event => setModel(event.currentTarget.value)} />
          <label for="ai-daily">{s.aiDaily}</label><input id="ai-daily" type="number" required min="0" step="1" value={daily} onInput={event => setDaily(event.currentTarget.value)} />
          <label for="ai-hour">{s.aiHourLimit}</label><input id="ai-hour" type="number" required min="0" step="any" value={hour} onInput={event => setHour(event.currentTarget.value)} />
          <label for="ai-day">{s.aiDayLimit}</label><input id="ai-day" type="number" required min="0" step="any" value={day} onInput={event => setDay(event.currentTarget.value)} />
          <button type="submit">{s.saveAiSettings}</button>
        </fieldset>
      </form>
      <p>{s.aiKey}: {settings.ai_api_key_last4 ? `••••${settings.ai_api_key_last4}` : s.notIssued}</p>
      <form onSubmit={event => { event.preventDefault(); void run(async () => {
        try { await request(`${base}/key`, 'PUT', { key }); } finally { setKey(''); }
        await load(); setMessage(s.saved);
      }); }}>
        <label for="ai-key">{s.aiKey}</label><input id="ai-key" type="password" autoComplete="off" required minLength={8} maxLength={4096} value={key} onInput={event => setKey(event.currentTarget.value)} disabled={busy} />
        <button disabled={busy || !settings.ai_provider} type="submit">{s.saveAiKey}</button>
        <button type="button" disabled={busy || !settings.ai_api_key_last4} onClick={() => void run(async () => { await request(`${base}/key`, 'DELETE'); setKey(''); await load(); setMessage(s.saved); })}>{s.remove}</button>
      </form>
      <button disabled={busy || !settings.ai_api_key_last4} onClick={() => void run(async () => {
        try { await request(`${base}/test`, 'POST'); setMessage(s.aiTestPassed); } finally { setUsage(await request<Usage>(`${base}/usage`)); }
      })}>{s.aiTest}</button><p>{s.aiTestHint}</p>
      <form onSubmit={event => { event.preventDefault(); void run(async () => {
        await request(`${base}/prices`, 'PUT', { provider, model, input_per_mtok: Number(inputPrice), cached_input_per_mtok: Number(cachePrice), cache_write_per_mtok: Number(writePrice), output_per_mtok: Number(outputPrice) });
        await load(); setMessage(s.saved);
      }); }}>
        <fieldset disabled={busy}><legend>{s.aiPrices}</legend>
          <p>{provider} / {model}</p>
          <label for="ai-price-input">{s.aiInputPrice}</label><input id="ai-price-input" type="number" required min="0.001" step="any" value={inputPrice} onInput={event => setInputPrice(event.currentTarget.value)} />
          <label for="ai-price-cache">{s.aiCachePrice}</label><input id="ai-price-cache" type="number" required min="0" max={inputPrice || undefined} step="any" value={cachePrice} onInput={event => setCachePrice(event.currentTarget.value)} />
          <label for="ai-price-write">{s.aiWritePrice}</label><input id="ai-price-write" type="number" required min="0.001" step="any" value={writePrice} onInput={event => setWritePrice(event.currentTarget.value)} />
          <label for="ai-price-output">{s.aiOutputPrice}</label><input id="ai-price-output" type="number" required min="0.001" step="any" value={outputPrice} onInput={event => setOutputPrice(event.currentTarget.value)} />
          <button type="submit">{s.saveAiPrice}</button>
        </fieldset>
      </form>
      {usage && <div><h3>{s.aiUsage}</h3>
        <p>{s.aiHour}: ${usage.hour.estimated_cost.toFixed(6)} / {usage.hour.calls} {s.aiCalls}</p>
        <p>{s.aiTokenUsage}: {usage.hour.input_tokens} / {usage.hour.cached_input_tokens} / {usage.hour.cache_write_tokens} / {usage.hour.output_tokens} / {usage.hour.unknown_tokens}</p>
        <p>{s.aiDay}: ${usage.day.estimated_cost.toFixed(6)} / {usage.day.calls} {s.aiCalls}</p>
        <p>{s.aiTokenUsage}: {usage.day.input_tokens} / {usage.day.cached_input_tokens} / {usage.day.cache_write_tokens} / {usage.day.output_tokens} / {usage.day.unknown_tokens}</p>
        <p>{s.aiToday}: {usage.today} / {usage.daily_limit}</p>
        <p role="status">{usage.ai_paused ? s.aiPaused : usage.daily_limit_reached ? s.aiDailyReached : s.aiRunning}</p>
        {usage.ai_paused && <button disabled={busy} onClick={() => void run(async () => { await request(`${base}/resume`, 'POST'); await load(); setMessage(s.aiResumeHint); })}>{s.aiResume}</button>}
        <button disabled={busy} onClick={() => void run(load)}>{s.retry}</button>
      </div>}
    </>}
    {message && <p role={error ? 'alert' : 'status'} class={error ? 'message error' : 'message'}>{message}</p>}
  </section>;
}
