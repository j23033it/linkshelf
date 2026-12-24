import { useEffect, useState } from 'preact/hooks';
import { strings as s } from './strings';
import { ApiError, useAction, type AiTestResult } from './api';
import { ErrorMessage } from './ui';
import { DEFAULT_MODEL, DEFAULT_PROVIDER, type Price, type Provider, type ThinkingLevel } from '../server/ai/model';

type Settings = {
  ai_provider: Provider;
  ai_model: string;
  ai_thinking_level: ThinkingLevel;
  ai_api_key_last4: string | null;
  daily_limit: number;
  cost_limit_1h: number;
  cost_limit_24h: number;
  builtin_prices: Record<Provider, Record<string, Price>>;
  price_overrides: (Price & { provider: Provider; model: string })[];
};

type WindowUsage = {
  calls: number;
  estimated_cost: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  unknown_tokens: number;
};

type Usage = {
  hour: WindowUsage;
  day: WindowUsage;
  today: number;
  daily_limit: number;
  ai_paused: boolean;
  daily_limit_reached: boolean;
  pause_reason: string | null;
  unknown_usage_paths: string[];
};

type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
const base = '/api/settings/ai';

export function AiTestDetails({ result }: { result: AiTestResult }) {
  return <div class="muted" role="status" style={{ overflowWrap: 'anywhere' }}>
    <p>{result.ok ? s.aiTestPassed : s.aiTestFailed} · {s.aiTestReason}: {result.reason}
      {' · '}{s.aiTestHttpStatus}: {result.http_status ?? s.aiTestNoHttpResponse}
      {' · '}{s.aiTestDuration}: {result.duration_ms} ms</p>
    {result.unknown_usage_paths.length > 0 && <p>{s.aiUnknownUsageFields}: {result.unknown_usage_paths.join(', ')}</p>}
  </div>;
}

function Meter({ label, value, limit, money = true }: { label: string; value: number; limit: number; money?: boolean }) {
  const display = money ? `$${value.toFixed(4)} / $${limit.toFixed(2)}` : `${value} / ${limit}`;
  return <div class="usage-row">
    <div><span>{label}</span><span class="muted">{display}</span></div>
    <progress aria-label={label} max={limit || 1} value={Math.min(value, limit || 1)} />
  </div>;
}

export function AiSettings({ request }: { request: Request }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [key, setKey] = useState('');
  const [prices, setPrices] = useState(['', '', '', '']);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [daily, setDaily] = useState('100');
  const [hour, setHour] = useState('0.5');
  const [day, setDay] = useState('2');
  const [message, setMessage] = useState('');
  const action = useAction(), { busy, run } = action;

  async function load() {
    const [next, used] = await Promise.all([request<Settings>(base), request<Usage>(`${base}/usage`)]);
    setSettings(next);
    setUsage(used);
    setDaily(String(next.daily_limit));
    setHour(String(next.cost_limit_1h));
    setDay(String(next.cost_limit_24h));
    const price = next.price_overrides.find(p => p.provider === DEFAULT_PROVIDER && p.model === next.ai_model)
      ?? next.builtin_prices[DEFAULT_PROVIDER]?.[next.ai_model];
    setPrices(price ? [price.input_per_mtok, price.cached_input_per_mtok, price.cache_write_per_mtok, price.output_per_mtok].map(String) : ['', '', '', '']);
  }

  useEffect(() => { void run(load); }, []);

  const level = settings?.ai_thinking_level ?? 'low';
  const last4 = settings?.ai_api_key_last4 ?? null;

  return <div class="ai-settings" aria-busy={busy}>
    <h2 class="group-title">{s.aiSettings}</h2>
    {!settings && <button disabled={busy} onClick={() => void run(load)}>{busy ? s.loading : s.retry}</button>}
    {settings && <>
      <section class="group" aria-label={s.aiSettings}>
        <label>{s.aiMode}</label>
        <div class="segments" role="group" aria-label={s.aiMode}>
          {(['low', 'medium'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              disabled={busy}
              aria-pressed={level === mode}
              onClick={() => {
                if (level === mode) return;
                void run(async () => {
                  await request(base, 'PUT', { ai_thinking_level: mode });
                  await load();
                  setMessage(s.saved);
                });
              }}
            >{mode === 'low' ? s.aiModeLow : s.aiModeMedium}</button>
          ))}
        </div>
        <p class="muted">{level === 'low' ? s.aiModeLowHint : s.aiModeMediumHint}</p>

        <details class="settings-details">
          <summary>{s.aiKey}<span class="muted">{last4 ? `••••${last4}` : s.notIssued}</span></summary>
          <form onSubmit={event => {
            event.preventDefault();
            void run(async () => {
              try { await request(`${base}/key`, 'PUT', { key }); } finally { setKey(''); }
              await load();
              setMessage(s.saved);
            });
          }}>
            <fieldset disabled={busy}>
              <label for="ai-key">{s.aiKey}</label>
              <input id="ai-key" type="password" autoComplete="off" required minLength={8} maxLength={4096} value={key} onInput={event => setKey(event.currentTarget.value)} />
              <div class="actions">
                <button type="submit">{s.saveAiKey}</button>
                <button type="button" class="danger" disabled={!last4} onClick={() => void run(async () => {
                  await request(`${base}/key`, 'DELETE');
                  setKey('');
                  await load();
                  setMessage(s.saved);
                })}>{s.remove}</button>
              </div>
            </fieldset>
          </form>
        </details>

        <button class="text-button" disabled={busy || !last4} onClick={() => {
          if (confirm(s.confirmAiTest)) void run(async () => {
            setMessage('');
            setTestResult(null);
            try { setTestResult(await request<AiTestResult>(`${base}/test`, 'POST')); }
            catch (error) { if (error instanceof ApiError && error.aiTestResult) setTestResult(error.aiTestResult); throw error; }
            finally { await load(); }
          });
        }}>{s.aiTest}</button>
        <p class="muted">{s.aiTestHint}</p>
        {testResult && <AiTestDetails result={testResult} />}

        <details class="settings-details">
          <summary>{s.aiPrices}</summary>
          <form onSubmit={event => {
            event.preventDefault();
            void run(async () => {
              await request(`${base}/prices`, 'PUT', {
                provider: DEFAULT_PROVIDER,
                model: DEFAULT_MODEL,
                input_per_mtok: Number(prices[0]),
                cached_input_per_mtok: Number(prices[1]),
                cache_write_per_mtok: Number(prices[2]),
                output_per_mtok: Number(prices[3]),
              });
              await load();
              setMessage(s.saved);
            });
          }}>
            <fieldset disabled={busy}>
              <p class="muted">Gemini / {settings.ai_model}</p>
              {[s.aiInputPrice, s.aiCachePrice, s.aiWritePrice, s.aiOutputPrice].map((label, index) => <div key={index}>
                <label for={`ai-price-${index}`}>{label}</label>
                <input id={`ai-price-${index}`} type="number" required min={index === 1 ? '0' : '0.001'} max={index === 1 ? prices[0] || undefined : undefined} step="any" value={prices[index]} onInput={event => {
                  const value = event.currentTarget.value;
                  setPrices(old => old.map((p, i) => i === index ? value : p));
                }} />
              </div>)}
              <button type="submit">{s.saveAiPrice}</button>
            </fieldset>
          </form>
        </details>
      </section>

      <section class="group">
        <form onSubmit={event => {
          event.preventDefault();
          void run(async () => {
            await request(base, 'PUT', { daily_limit: Number(daily), cost_limit_1h: Number(hour), cost_limit_24h: Number(day) });
            await load();
            setMessage(s.saved);
          });
        }}>
          <fieldset disabled={busy}>
            <label for="ai-daily">{s.aiDaily}</label>
            <input id="ai-daily" type="number" required min="0" step="1" value={daily} onInput={event => setDaily(event.currentTarget.value)} />
            <label for="ai-hour">{s.aiHourLimit}</label>
            <input id="ai-hour" type="number" required min="0" step="any" value={hour} onInput={event => setHour(event.currentTarget.value)} />
            <label for="ai-day">{s.aiDayLimit}</label>
            <input id="ai-day" type="number" required min="0" step="any" value={day} onInput={event => setDay(event.currentTarget.value)} />
            <button type="submit">{s.saveAiSettings}</button>
          </fieldset>
        </form>
      </section>
    </>}

    {settings && !usage && <button class="text-button" disabled={busy} onClick={() => void run(load)}>{s.retry}</button>}
    {settings && usage && <>
      <h2 class="group-title">{s.aiUsage}</h2>
      <section class="group">
        <Meter label={s.aiHour} value={usage.hour.estimated_cost} limit={settings.cost_limit_1h} />
        <Meter label={s.aiDay} value={usage.day.estimated_cost} limit={settings.cost_limit_24h} />
        <Meter label={s.aiToday} value={usage.today} limit={usage.daily_limit} money={false} />
        <p class="status-text" role="status">{usage.ai_paused ? s.aiPaused : usage.daily_limit_reached ? s.aiDailyReached : s.aiRunning}</p>
        {usage.pause_reason && <p class="muted">{s.pauseReason}: {s.errors[usage.pause_reason] ?? usage.pause_reason}</p>}
        {usage.unknown_usage_paths?.length > 0 && <p class="muted" style={{ overflowWrap: 'anywhere' }}>{s.aiUnknownUsageFields}: {usage.unknown_usage_paths.join(', ')}</p>}
        {usage.ai_paused && <button disabled={busy} onClick={() => {
          if (confirm(s.confirmResume)) void run(async () => {
            await request(`${base}/resume`, 'POST');
            await load();
            setMessage(s.aiResumeHint);
          });
        }}>{s.aiResume}</button>}
        <details>
          <summary>{s.aiTokenUsage}</summary>
          <p class="muted">{s.aiHour}: {usage.hour.calls} {s.aiCalls} · {usage.hour.input_tokens} / {usage.hour.cached_input_tokens} / {usage.hour.cache_write_tokens} / {usage.hour.output_tokens} / {usage.hour.unknown_tokens}</p>
          <p class="muted">{s.aiDay}: {usage.day.calls} {s.aiCalls} · {usage.day.input_tokens} / {usage.day.cached_input_tokens} / {usage.day.cache_write_tokens} / {usage.day.output_tokens} / {usage.day.unknown_tokens}</p>
        </details>
        <button class="text-button" disabled={busy} onClick={() => void run(load)}>{s.retry}</button>
      </section>
    </>}
    <ErrorMessage error={action.error} />
    {message && <p class="message" role="status">{message}</p>}
  </div>;
}
