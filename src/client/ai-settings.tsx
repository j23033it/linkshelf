import { useEffect, useState } from 'preact/hooks';
import { strings as s } from './strings';
import { ApiError, useAction, type AiTestResult } from './api';
import { ErrorMessage } from './ui';
import { type ThinkingLevel } from '../server/ai/model';

type Settings = {
  ai_thinking_level: ThinkingLevel;
  ai_api_key_last4: string | null;
  cost_limit_1h: number;
  cost_limit_24h: number;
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
  week_cost?: number | null;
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
    <progress aria-label={label} aria-valuetext={display} max={limit || 1} value={Math.min(value, limit || 1)} />
  </div>;
}

export function AiSettings({ request }: { request: Request }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [key, setKey] = useState('');
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [message, setMessage] = useState('');
  const action = useAction(), { busy, run } = action;

  async function load() {
    const [next, used] = await Promise.all([request<Settings>(base), request<Usage>(`${base}/usage`)]);
    setSettings(next);
    setUsage(used);
  }

  useEffect(() => { void run(load); }, []);

  const level = settings?.ai_thinking_level ?? 'low';
  const last4 = settings?.ai_api_key_last4 ?? null;

  return <div class="ai-settings" aria-busy={busy}>
    <h2 class="group-title">{s.aiSettings}</h2>
    {!settings && <button disabled={busy} onClick={() => void run(load)}>{busy ? s.loading : s.retry}</button>}
    {settings && <>
      <section class="group" aria-label={s.aiSettings}>
        <h3>{s.aiMode}</h3>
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
              try { await request(`${base}/key`, 'PUT', { key }); } finally { setKey(''); setTestResult(null); }
              await load();
              setMessage(s.saved);
            });
          }}>
            <fieldset disabled={busy}>
              <label for="ai-key">{s.aiKey}</label>
              <input id="ai-key" type="password" autoComplete="off" required minLength={8} maxLength={4096} value={key} onInput={event => setKey(event.currentTarget.value)} />
              <div class="actions">
                <button class="primary" type="submit">{s.saveAiKey}</button>
                <button type="button" class="danger" disabled={!last4} onClick={() => void run(async () => {
                  await request(`${base}/key`, 'DELETE');
                  setKey('');
                  setTestResult(null);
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
      </section>
    </>}

    {settings && !usage && <button class="text-button" disabled={busy} onClick={() => void run(load)}>{s.retry}</button>}
    {settings && usage && <>
      <h2 class="group-title">{s.aiUsage}</h2>
      <section class="group" aria-label={s.aiUsage}>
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
        <Meter label={s.aiHour} value={usage.hour.estimated_cost} limit={settings.cost_limit_1h} />
        <Meter label={s.aiDay} value={usage.day.estimated_cost} limit={settings.cost_limit_24h} />
        {usage.week_cost != null && <div class="usage-row">
          <div><span>{s.aiWeekCost}</span><span class="muted">${usage.week_cost.toFixed(4)}</span></div>
        </div>}
        <Meter label={s.aiToday} value={usage.today} limit={usage.daily_limit} money={false} />
        <details class="settings-details">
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
