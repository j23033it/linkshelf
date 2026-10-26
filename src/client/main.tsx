import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  browserSupportsWebAuthn, startRegistration, startAuthentication,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { strings as s } from './strings';
import './style.css';
import { AiSettings } from './ai-settings';

type AuthStatus = { authenticated: boolean; setupRequired: boolean };
type Passkey = { id: string; name: string; last_used_at: number | null };
type Purpose = 'ios' | 'extension' | 'mcp';
type Token = { purpose: Purpose };
class ApiError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new ApiError((data as { error: string }).error, response.status);
  return data as T;
}

function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [page, setPage] = useState<'home' | 'settings'>('home');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [secret, setSecret] = useState('');
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [name, setName] = useState('');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [issued, setIssued] = useState<{ purpose: Purpose; token: string } | null>(null);
  const supportsPasskeys = browserSupportsWebAuthn();

  async function refresh() {
    const next = await api<AuthStatus>('/api/auth/status');
    setStatus(next);
    if (!next.authenticated) { setIssued(null); setPasskeys([]); setTokens([]); setPage('home'); }
    return next;
  }
  async function loadSettings() {
    const [keys, currentTokens] = await Promise.all([api<Passkey[]>('/api/passkeys'), api<Token[]>('/api/tokens')]);
    setPasskeys(keys); setTokens(currentTokens);
    setNames(Object.fromEntries(keys.map(key => [key.id, key.name])));
  }
  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await task(); }
    catch (err) {
      setError(err instanceof ApiError ? (s.errors[err.code] ?? s.error) : s.error);
      if (err instanceof ApiError && (err.status === 401 || err.code === 'setup_closed')) {
        try { await refresh(); } catch { /* Retain the actionable error. */ }
      }
    } finally { setBusy(false); }
  }
  useEffect(() => { void run(async () => { await refresh(); }); }, []);

  async function register(setup: boolean) {
    const base = setup ? '/api/auth/setup' : '/api/passkeys';
    const options = await api<PublicKeyCredentialCreationOptionsJSON>(`${base}/options`, 'POST', setup ? { secret } : {});
    setSecret('');
    const response = await startRegistration({ optionsJSON: options });
    await api(`${base}/verify`, 'POST', { response, name: name.trim() || s.defaultPasskey });
    setName('');
    await refresh();
    if (!setup) { await loadSettings(); setNotice(s.passkeyAdded); }
  }
  async function login() {
    const options = await api<PublicKeyCredentialRequestOptionsJSON>('/api/auth/login/options', 'POST');
    const response = await startAuthentication({ optionsJSON: options });
    await api('/api/auth/login/verify', 'POST', { response });
    await refresh();
  }

  return <main class={status?.authenticated ? 'shell' : 'auth-shell'} aria-busy={busy}>
    <header><a class="brand" href="/">{s.appName}</a>
      {status?.authenticated && <nav aria-label={s.appName}>
        <button disabled={busy} aria-current={page === 'home' ? 'page' : undefined} onClick={() => { setPage('home'); setIssued(null); }}>{s.home}</button>
        <button disabled={busy} aria-current={page === 'settings' ? 'page' : undefined} onClick={() => void run(async () => { await loadSettings(); setPage('settings'); })}>{s.settings}</button>
      </nav>}
    </header>
    {!status && !error && <p role="status">{s.loading}</p>}
    {!status && error && <button disabled={busy} onClick={() => void run(async () => { await refresh(); })}>{s.retry}</button>}
    {status && !status.authenticated && <section class="card auth-card">
      {status.setupRequired ? <form onSubmit={event => { event.preventDefault(); void run(() => register(true)); }}>
        <h1>{s.setup}</h1>
        <label for="setup-secret">{s.secret}</label>
        <input id="setup-secret" type="password" autoComplete="off" required value={secret} maxLength={1024} onInput={event => setSecret(event.currentTarget.value)} disabled={busy} />
        <button class="primary" disabled={busy || !supportsPasskeys || !secret}>{busy ? s.working : s.register}</button>
      </form> : <button class="primary" disabled={busy || !supportsPasskeys} onClick={() => void run(login)}>{busy ? s.working : s.login}</button>}
      {!supportsPasskeys && <p role="alert">{s.unsupported}</p>}
    </section>}
    {status?.authenticated && page === 'home' && <section class="card"><h1>{s.home}</h1><p class="status-pill">{s.loggedIn}</p><p class="muted">{s.homePlaceholder}</p></section>}
    {status?.authenticated && page === 'settings' && <>
      <h1>{s.settings}</h1>
      <section class="card"><h2>{s.passkeys}</h2>
        <ul>{passkeys.map(key => <li key={key.id}>
          <form onSubmit={event => { event.preventDefault(); void run(async () => { await api(`/api/passkeys/${key.id}`, 'PATCH', { name: names[key.id] }); await loadSettings(); setNotice(s.saved); }); }}>
            <label for={`name-${key.id}`}>{s.passkeyName}</label>
            <input id={`name-${key.id}`} value={names[key.id] ?? key.name} maxLength={100} required disabled={busy} onInput={event => setNames({ ...names, [key.id]: event.currentTarget.value })} />
            <p class="muted">{s.lastUsed}: {key.last_used_at ? new Date(key.last_used_at).toLocaleString('ja-JP') : s.never}</p>
            <div class="actions"><button disabled={busy}>{s.rename}</button><button type="button" disabled={busy || passkeys.length <= 1} onClick={() => { if (confirm(s.confirmRemove)) void run(async () => { await api(`/api/passkeys/${key.id}`, 'DELETE'); await loadSettings(); setNotice(s.passkeyRemoved); }); }}>{s.remove}</button></div>
          </form>
        </li>)}</ul>
        {passkeys.length === 1 && <p class="muted">{s.lastKey}</p>}
        <form onSubmit={event => { event.preventDefault(); void run(() => register(false)); }}>
          <label for="new-name">{s.passkeyName}</label>
          <input id="new-name" value={name} maxLength={100} disabled={busy} onInput={event => setName(event.currentTarget.value)} />
          <button disabled={busy || !supportsPasskeys}>{s.addPasskey}</button>
          {!supportsPasskeys && <p>{s.unsupported}</p>}
        </form>
      </section>
      <section class="card"><h2>{s.tokens}</h2>
        <ul>{(['ios', 'extension', 'mcp'] as const).map(purpose => {
          const exists = tokens.some(token => token.purpose === purpose);
          return <li key={purpose} class="token-row"><div><strong>{s[purpose]}</strong><p class="muted">{exists ? s.issued : s.notIssued}</p></div>
            <button disabled={busy} onClick={() => { if (!exists || confirm(s.confirmReissue)) void run(async () => { setIssued(null); setIssued(await api(`/api/tokens/${purpose}`, 'POST')); await loadSettings(); }); }}>{exists ? s.reissue : s.issue}</button>
          </li>;
        })}</ul>
        {issued && <div class="token-result"><p><strong>{s[issued.purpose]}</strong> — {s.tokenOnce}</p><label for="token-value">{s.tokenValue}</label><textarea id="token-value" readOnly value={issued.token} spellcheck={false} /><button onClick={() => setIssued(null)}>{s.closeToken}</button></div>}
      </section>
      <AiSettings request={api} />
      <section class="card actions"><button disabled={busy} onClick={() => void run(async () => { await api('/api/auth/logout', 'POST'); await refresh(); })}>{s.logout}</button>
        <button disabled={busy} onClick={() => { if (confirm(s.confirmLogoutAll)) void run(async () => { await api('/api/auth/logout-all', 'POST'); await refresh(); }); }}>{s.logoutAll}</button>
      </section>
    </>}
    {error && <p class="message error" role="alert">{error}</p>}
    {notice && <p class="message" role="status">{notice}</p>}
  </main>;
}

render(<App />, document.getElementById('app')!);
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { void navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}
