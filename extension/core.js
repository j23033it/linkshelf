// No browser APIs here: the service worker supplies storage, tabs, permissions and fetch.
export const TARGETS = Object.freeze({
  production: 'https://linkshelf.0030514.xyz',
  local: 'http://localhost:5173',
});
export const LOCAL_PERMISSION = 'http://localhost:5173/*';
export const BADGE_DURATION_MS = 4000;
export const REQUEST_TIMEOUT_MS = 15000;
export const failure = (reason, status) => ({ state: 'error', reason, ...(status === undefined ? {} : { status }) });
export const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

export function pageError(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol)) return 'invalid_page';
    if (url.username || url.password) return 'credentials_url';
    return null;
  } catch { return 'invalid_page'; }
}

export function connection(settings) {
  const target = settings.target ?? 'production';
  if (!Object.hasOwn(TARGETS, target)) return null;
  return { origin: TARGETS[target], token: settings[`${target}Token`], target };
}

export function interpretResponse(status, body) {
  if (status !== 200 && status !== 201) {
    const known = ['unauthorized', 'token_scope_forbidden', 'invalid_url', 'body_too_large', 'internal_error'];
    return failure(known.includes(body?.error) ? body.error : 'http_error', status);
  }
  if (body?.ok !== true || typeof body.id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(body.id)
    || body.duplicate !== (status === 200)) return failure('invalid_response');
  return { state: body.duplicate ? 'duplicate' : 'success', id: body.id };
}

export function badgeState(state) {
  return ({
    pending: { textKey: 'badgePending', color: '#555555' },
    success: { textKey: 'badgeSuccess', color: '#216e39' },
    duplicate: { textKey: 'badgeDuplicate', color: '#2457aa' },
    error: { textKey: 'badgeError', color: '#b42318' },
    idle: { textKey: '', color: '#555555' },
  })[state];
}

// Only repeated saves of the captured target may share an in-flight result.
export function singleFlight(task) {
  let pending;
  let pendingKey;
  return (key, ...args) => {
    if (pending) return key === pendingKey ? pending : Promise.resolve(failure('busy'));
    pendingKey = key;
    pending = Promise.resolve().then(() => task(...args)).finally(() => { pending = undefined; pendingKey = undefined; });
    return pending;
  };
}

export async function saveCurrentTab({ readSettings, currentTab, hasPermission, fetcher }) {
  const config = connection(await readSettings());
  if (!config) return failure('invalid_target');
  if (!config.token) return failure('missing_token');
  if (!validToken(config.token)) return failure('invalid_token');
  if (!await hasPermission(`${config.origin}/*`)) return failure('permission_required');
  const tab = await currentTab();
  const error = pageError(tab?.url);
  if (error) return failure(error);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(`${config.origin}/api/ingest`, {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
      headers: { 'Authorization': `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: tab.url }),
    });
    let body;
    try { body = await response.json(); } catch (error) {
      // Invalid JSON is an untrusted response; interrupted body reads are transport failures.
      if (!(error instanceof SyntaxError)) throw error;
    }
    return { ...interpretResponse(response.status, body), origin: config.origin };
  } catch { return failure(controller.signal.aborted ? 'timeout' : 'network'); }
  finally { clearTimeout(timer); }
}

// Injected scheduler keeps the lifetime and replacement of badge results testable.
export function createBadgePresenter({ write, schedule = setTimeout, cancel = clearTimeout }) {
  let timer;
  let revision = 0;
  let writes = Promise.resolve();
  return (state, title) => {
    const current = ++revision;
    cancel(timer);
    // Serial writes prevent a delayed old update from overwriting a newer result.
    writes = writes.catch(() => {}).then(() => write(badgeState(state), title));
    if (state !== 'pending') timer = schedule(() => {
      if (revision === current) {
        writes = writes.catch(() => {}).then(() => write(badgeState('idle'), ''));
        void writes.catch(() => {});
      }
    }, BADGE_DURATION_MS);
    return writes;
  };
}
