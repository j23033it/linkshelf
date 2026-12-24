import { downloadExport } from './export';
import { useEffect, useState } from 'preact/hooks';
import { browserSupportsWebAuthn, startRegistration, startAuthentication, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { api, date, useAction } from './api';
import { ErrorMessage } from './ui';
import { strings as s } from './strings';
import { AiSettings } from './ai-settings';

export type AuthStatus = { authenticated: boolean; setupRequired: boolean };
export function Auth({ status, refresh }: { status: AuthStatus; refresh: () => Promise<void> }) {
  const [secret, setSecret] = useState(''), action = useAction(), supported = browserSupportsWebAuthn();
  return <main class="auth-shell"><a class="brand" href="/">{s.appName}</a><section class="auth-card">
    {status.setupRequired ? <form onSubmit={event => { event.preventDefault(); void action.run(async () => {
      const options = await api<PublicKeyCredentialCreationOptionsJSON>('/api/auth/setup/options', 'POST', { secret }); setSecret('');
      const response = await startRegistration({ optionsJSON: options }); await api('/api/auth/setup/verify', 'POST', { response, name: s.defaultPasskey }); await refresh();
    }); }}><h1>{s.setup}</h1><label for="setup-secret">{s.secret}</label><input id="setup-secret" autoFocus type="password" autoComplete="off" maxLength={1024} value={secret} disabled={action.busy} required onInput={e => setSecret(e.currentTarget.value)} /><button class="primary" disabled={action.busy || !supported || !secret}>{action.busy ? s.working : s.register}</button></form>
      : <button class="primary" disabled={action.busy || !supported} onClick={() => void action.run(async () => { const options = await api<PublicKeyCredentialRequestOptionsJSON>('/api/auth/login/options', 'POST'); const response = await startAuthentication({ optionsJSON: options }); await api('/api/auth/login/verify', 'POST', { response }); await refresh(); })}>{action.busy ? s.working : s.login}</button>}
    {!supported && <p role="alert">{s.unsupported}</p>}<ErrorMessage error={action.error} />
  </section></main>;
}

const MOBILE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const MOBILE_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function MobileAuth({ status, refresh }: { status: AuthStatus; refresh: () => Promise<void> }) {
  const action = useAction();
  const [redirecting, setRedirecting] = useState(false);
  const params = new URLSearchParams(location.search);
  const challenge = params.get('code_challenge') ?? '';
  const state = params.get('state') ?? '';
  const validParams = MOBILE_CHALLENGE_RE.test(challenge) && MOBILE_STATE_RE.test(state);

  if (!validParams) {
    return <main class="auth-shell"><a class="brand" href="/">{s.appName}</a><section class="auth-card">
      <h1>{s.mobileAuthTitle}</h1><p role="alert">{s.mobileAuthInvalid}</p>
    </section></main>;
  }
  if (!status.authenticated) {
    return <Auth status={status} refresh={refresh} />;
  }
  return <main class="auth-shell"><a class="brand" href="/">{s.appName}</a><section class="auth-card">
    <h1>{s.mobileAuthTitle}</h1>
    <p>{redirecting ? s.mobileAuthRedirecting : s.mobileAuthConfirm}</p>
    <button class="primary" disabled={action.busy || redirecting} onClick={() => void action.run(async () => {
      const { code } = await api<{ code: string }>('/api/auth/mobile/code', 'POST', { code_challenge: challenge });
      setRedirecting(true);
      location.href = `linkshelf://auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    })}>{action.busy || redirecting ? s.working : s.mobileAuthContinue}</button>
    <ErrorMessage error={action.error} />
  </section></main>;
}
type Passkey = { id: string; name: string; last_used_at: number | null };
type Purpose = 'ios' | 'extension' | 'mcp';
type Token = { purpose: Purpose };
export function Settings({ refresh }: { refresh: () => Promise<void> }) {
  const [keys, setKeys] = useState<Passkey[]>([]), [tokens, setTokens] = useState<Token[]>([]), [name, setName] = useState('');
  const [issued, setIssued] = useState<{ purpose: Purpose; token: string } | null>(null), [loaded, setLoaded] = useState(false);
  const action = useAction();
  async function load() { const [keys, tokens] = await Promise.all([api<Passkey[]>('/api/passkeys'), api<Token[]>('/api/tokens')]); setKeys(keys); setTokens(tokens); setLoaded(true); }
  useEffect(() => { void action.run(load); }, []);
  return <section class="settings-page page"><h1>{s.settings}</h1><AiSettings request={api} />
    <h2 class="group-title">{s.tokens}</h2><section class="group" aria-label={s.tokens}><ul class="plain-list">{(['ios', 'extension', 'mcp'] as const).map(purpose => {
      const exists = tokens.some(token => token.purpose === purpose);
      return <li class="settings-row" key={purpose}><div>{s[purpose]}<small>{exists ? s.issued : s.notIssued}</small></div><button class="text-button" aria-label={s[purpose] + " " + (exists ? s.reissue : s.issue)} disabled={action.busy || !loaded} onClick={() => { if (!exists || confirm(s.confirmReissue)) void action.run(async () => { setIssued(null); setIssued(await api('/api/tokens/' + purpose, 'POST')); await load(); }); }}>{exists ? s.reissue : s.issue}</button></li>;
    })}</ul>
      {issued && <div class="token-result"><p>{s.tokenOnce}</p><label for="issued-token">{s.tokenValue}</label><textarea id="issued-token" readOnly spellcheck={false} value={issued.token} /><button onClick={() => setIssued(null)}>{s.closeToken}</button></div>}
      <div class="guide-links"><a href="/guides/ios.html" target="_blank" rel="noopener noreferrer">{s.iosGuide} ↗</a><a href="/guides/mcp.html" target="_blank" rel="noopener noreferrer">{s.mcpGuide} ↗</a><p class="muted">{s.guidesPending}</p></div>
    </section>
    <h2 class="group-title">{s.passkeys}</h2><section class="group" aria-label={s.passkeys}><ul class="plain-list">{keys.map(key => <li class="settings-row" key={key.id}><div>{key.name}<small>{s.lastUsed}: {key.last_used_at ? date(key.last_used_at, true) : s.never}</small></div><button class="text-button danger" aria-label={key.name + " " + s.remove} disabled={action.busy || keys.length <= 1} onClick={() => { if (confirm(s.confirmRemove)) void action.run(async () => { await api('/api/passkeys/' + key.id, 'DELETE'); await load(); }); }}>{s.remove}</button></li>)}</ul>
      {keys.length === 1 && <p class="muted">{s.lastKey}</p>}
      <details><summary>{s.addPasskey}</summary><form onSubmit={event => { event.preventDefault(); void action.run(async () => {
        const options = await api<PublicKeyCredentialCreationOptionsJSON>('/api/passkeys/options', 'POST', {}); const response = await startRegistration({ optionsJSON: options });
        await api('/api/passkeys/verify', 'POST', { response, name: name.trim() || s.defaultPasskey }); setName(''); await load();
      }); }}><label for="passkey-name">{s.passkeyName}</label><input id="passkey-name" value={name} maxLength={100} disabled={action.busy} onInput={e => setName(e.currentTarget.value)} /><button disabled={action.busy || !browserSupportsWebAuthn()}>{s.addPasskey}</button></form></details>
      <button class="text-button danger" disabled={action.busy} onClick={() => { if (confirm(s.confirmLogoutAll)) void action.run(async () => { await api('/api/auth/logout-all', 'POST'); await refresh(); }); }}>{s.logoutAll}</button>
    </section>
    <h2 class="group-title">{s.export}</h2><section class="group" aria-label={s.export}><button class="settings-row export-link" disabled={action.busy} onClick={() => void action.run(() => downloadExport(api))}>{action.busy ? s.working : s.exportJson} ↗</button><p class="muted">{s.exportHint}</p></section>
    <ErrorMessage error={action.error} />{!loaded && <button disabled={action.busy} onClick={() => void action.run(load)}>{action.busy ? s.loading : s.retry}</button>}
  </section>;
}
