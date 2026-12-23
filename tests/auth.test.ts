import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/server';
import { sha256, sha256Base64Url, toBase64, randomToken } from '../src/server/crypto';
import * as cryptoUtils from '../src/server/crypto';
import { SESSION_COOKIE, SESSION_LIFETIME, SESSION_REFRESH } from '../src/server/auth/session';
import { MOBILE_CODE_LIFETIME } from '../src/server/auth/mobile';
import { CHALLENGE_COOKIE, CHALLENGE_LIMIT } from '../src/server/auth/challenges';
import { FAILURE_LIMIT, FAILURE_WINDOW, OPTIONS_LIMIT, OPTIONS_WINDOW } from '../src/server/auth/rate-limit';
import type { Bindings, Session } from '../src/server/types';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';

vi.mock('@simplewebauthn/server', async importOriginal => {
  const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
  return { ...actual, verifyAuthenticationResponse: vi.fn(), verifyRegistrationResponse: vi.fn() };
});

const origin = 'http://localhost:5173';
// Ephemeral test fixture, never a configured deployment secret.
const setupSecret = 'test-fixture-setup-only';
const bindings: Bindings = { ...env, RP_ID: 'localhost', APP_ORIGIN: origin, SETUP_SECRET: setupSecret, ENCRYPTION_KEY: '' };

function request(path: string, options: { method?: string; body?: unknown; cookie?: string; origin?: string | null; bearer?: string; ip?: string } = {}) {
  const headers = new Headers({ 'CF-Connecting-IP': options.ip ?? '192.0.2.1' });
  if (options.origin !== null) headers.set('Origin', options.origin ?? origin);
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.bearer) headers.set('Authorization', `Bearer ${options.bearer}`);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  return app.request(`${origin}${path}`, {
    method: options.method ?? 'GET', headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  }, bindings);
}
function cookie(response: Response, name: string) {
  const found = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
  expect(found, `cookie ${name}`).toBeDefined();
  return found!.split(';')[0];
}
async function seedPasskey(id = 'key-1', credentialId = 'credential-1') {
  await env.DB.prepare(`INSERT INTO passkeys(id,credential_id,public_key,sign_count,transports,name,created_at)
    VALUES(?,?,?,0,'["internal"]','Test key',?)`).bind(id, credentialId, toBase64(new Uint8Array([1, 2, 3])), Date.now()).run();
}
async function seedSession(age = 0) {
  const token = randomToken();
  const now = Date.now() - age;
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO sessions(id,token_hash,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?)`)
    .bind(id, await sha256(token), now, now, now + SESSION_LIFETIME).run();
  return { id, cookie: `${SESSION_COOKIE}=${token}`, token, seen: now };
}
function registrationResult(credentialId: string) {
  return {
    verified: true,
    registrationInfo: {
      fmt: 'none', aaguid: 'test-aaguid',
      credential: { id: credentialId, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ['internal'] },
      credentialType: 'public-key', attestationObject: new Uint8Array(), userVerified: true,
      credentialDeviceType: 'multiDevice', credentialBackedUp: true, origin,
    },
  } satisfies Awaited<ReturnType<typeof verifyRegistrationResponse>>;
}
function registrationSuccess(credentialId = 'new-credential') {
  vi.mocked(verifyRegistrationResponse).mockResolvedValue(registrationResult(credentialId));
}
function authenticationSuccess() {
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: true, authenticationInfo: {
    credentialID: 'credential-1', newCounter: 1, userVerified: true, credentialDeviceType: 'multiDevice',
    credentialBackedUp: true, origin, rpID: 'localhost',
  } });
}
async function setupOptions() {
  return request('/api/auth/setup/options', { method: 'POST', body: { secret: setupSecret } });
}

beforeEach(() => { vi.resetAllMocks(); });

describe('first setup and passkey login', () => {
  it('shows setup only until a passkey exists', async () => {
    expect(await (await request('/api/auth/status')).json()).toEqual({ setupRequired: true, authenticated: false });
    await seedPasskey();
    expect(await (await request('/api/auth/status')).json()).toEqual({ setupRequired: false, authenticated: false });
    expect((await setupOptions()).status).toBe(403);
    expect((await request('/api/auth/setup/verify', { method: 'POST', body: {} })).status).toBe(403);
  });
  it('requires the setup secret; registers a discoverable, verified passkey and issues a hashed session', async () => {
    expect((await request('/api/auth/setup/options', { method: 'POST', body: { secret: 'wrong' } })).status).toBe(401);
    const options = await setupOptions();
    expect(options.status).toBe(200);
    const optionsJSON = await options.json() as { authenticatorSelection: { residentKey: string; userVerification: string }; rp: { id: string } };
    expect(optionsJSON.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' });
    expect(optionsJSON.rp.id).toBe('localhost');
    registrationSuccess();
    const verified = await request('/api/auth/setup/verify', { method: 'POST', cookie: cookie(options, CHALLENGE_COOKIE), body: { response: {}, name: 'Phone' } });
    expect(verified.status).toBe(201);
    const sessionCookie = cookie(verified, SESSION_COOKIE);
    const header = verified.headers.getSetCookie().find(value => value.startsWith(`${SESSION_COOKIE}=`))!;
    for (const value of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', `Max-Age=${SESSION_LIFETIME / 1000}`]) expect(header).toContain(value);
    const session = await env.DB.prepare('SELECT * FROM sessions').first<Session>();
    expect(session!.token_hash).toBe(await sha256(sessionCookie.split('=')[1]));
    expect(JSON.stringify(session)).not.toContain(sessionCookie.split('=')[1]);
    expect((await request('/api/me', { cookie: sessionCookie })).status).toBe(200);
    expect(verifyRegistrationResponse).toHaveBeenCalledWith(expect.objectContaining({ expectedOrigin: origin, expectedRPID: 'localhost', requireUserVerification: true }));
  });
  it('consumes setup challenges once, expires them, and keeps setup closed across two pending registrations', async () => {
    registrationSuccess();
    const first = await setupOptions();
    const second = await setupOptions();
    const verify = (response: Response) => request('/api/auth/setup/verify', { method: 'POST', cookie: cookie(response, CHALLENGE_COOKIE), body: { response: {} } });
    expect((await verify(first)).status).toBe(201);
    expect((await verify(second)).status).toBe(403);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM passkeys').first<{ count: number }>())!.count).toBe(1);
  });
  it('rejects expired, missing or replayed setup challenges', async () => {
    registrationSuccess();
    expect((await request('/api/auth/setup/verify', { method: 'POST', body: {} })).status).toBe(401);
    const options = await setupOptions();
    await env.DB.prepare('UPDATE webauthn_challenges SET expires_at = 0').run();
    const opts = { method: 'POST', cookie: cookie(options, CHALLENGE_COOKIE), body: { response: {} } };
    expect((await request('/api/auth/setup/verify', opts)).status).toBe(401);
    expect((await request('/api/auth/setup/verify', opts)).status).toBe(401);
    expect(verifyRegistrationResponse).not.toHaveBeenCalled();
  });
  it('allows only one first registration when two valid verifications arrive concurrently', async () => {
    let arrived = 0;
    let release!: () => void;
    const bothVerifying = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(verifyRegistrationResponse).mockImplementation(async () => {
      const credentialId = `concurrent-credential-${++arrived}`;
      // Both requests have passed hasPasskeys before either can write a passkey.
      if (arrived === 2) release();
      await bothVerifying;
      return registrationResult(credentialId);
    });
    const first = await setupOptions(); const second = await setupOptions();
    const results = await Promise.all([first, second].map(options => request('/api/auth/setup/verify', {
      method: 'POST', cookie: cookie(options, CHALLENGE_COOKIE), body: { response: {} },
    })));
    expect(results.filter(response => response.status === 201)).toHaveLength(1);
    expect(results.filter(response => response.status === 409)).toHaveLength(1);
    expect(verifyRegistrationResponse).toHaveBeenCalledTimes(2);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM passkeys').first<{ count: number }>())!.count).toBe(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM sessions').first<{ count: number }>())!.count).toBe(1);
  });
  it('logs in without a username/allow-list; rejects reused challenges and bad signatures', async () => {
    await seedPasskey(); authenticationSuccess();
    const options = await request('/api/auth/login/options', { method: 'POST' });
    const json = await options.json() as { allowCredentials?: unknown[]; userVerification: string };
    expect(json.allowCredentials ?? []).toEqual([]);
    expect(json.userVerification).toBe('required');
    const opts = { method: 'POST', cookie: cookie(options, CHALLENGE_COOKIE), body: { response: { id: 'credential-1' } } };
    const loggedIn = await request('/api/auth/login/verify', opts);
    expect(loggedIn.status).toBe(200);
    expect((await request('/api/me', { cookie: cookie(loggedIn, SESSION_COOKIE) })).status).toBe(200);
    expect((await request('/api/auth/login/verify', opts)).status).toBe(401);
    expect((await env.DB.prepare('SELECT sign_count FROM passkeys').first<{ sign_count: number }>())!.sign_count).toBe(1);
    vi.mocked(verifyAuthenticationResponse).mockRejectedValue(new Error('invalid signature'));
    const retry = await request('/api/auth/login/options', { method: 'POST' });
    expect((await request('/api/auth/login/verify', { ...opts, cookie: cookie(retry, CHALLENGE_COOKIE) })).status).toBe(401);
    expect(verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({ requireUserVerification: true, expectedOrigin: origin, expectedRPID: 'localhost' }));
  });
  it('binds additional registration to the initiating session and rejects the public setup path', async () => {
    await seedPasskey(); const a = await seedSession(); const b = await seedSession(); registrationSuccess();
    expect((await request('/api/passkeys/options', { method: 'POST' })).status).toBe(401);
    const options = await request('/api/passkeys/options', { method: 'POST', cookie: a.cookie });
    expect(options.status).toBe(200);
    expect((await request('/api/passkeys/verify', { method: 'POST', cookie: `${b.cookie}; ${cookie(options, CHALLENGE_COOKIE)}`, body: { response: {} } })).status).toBe(401);
    const retry = await request('/api/passkeys/options', { method: 'POST', cookie: a.cookie });
    expect((await request('/api/passkeys/verify', { method: 'POST', cookie: `${a.cookie}; ${cookie(retry, CHALLENGE_COOKIE)}`, body: { response: {}, name: 'PC' } })).status).toBe(201);
    expect((await (await request('/api/passkeys', { cookie: a.cookie })).json() as unknown[])).toHaveLength(2);
  });
  it('renames passkeys and never deletes the last one', async () => {
    await seedPasskey(); const session = await seedSession();
    expect((await request('/api/passkeys/key-1', { method: 'DELETE', cookie: session.cookie })).status).toBe(409);
    await seedPasskey('key-2', 'credential-2');
    expect((await request('/api/passkeys/key-1', { method: 'PATCH', cookie: session.cookie, body: { name: 'Laptop' } })).status).toBe(200);
    expect((await env.DB.prepare('SELECT name FROM passkeys WHERE id = ?').bind('key-1').first<{ name: string }>())!.name).toBe('Laptop');
    expect((await request('/api/passkeys/key-2', { method: 'DELETE', cookie: session.cookie })).status).toBe(200);
    expect((await request('/api/passkeys/key-1', { method: 'DELETE', cookie: session.cookie })).status).toBe(409);
  });
  it('preserves one passkey when two deletions arrive concurrently', async () => {
    await seedPasskey(); await seedPasskey('key-2', 'credential-2'); const session = await seedSession();
    const results = await Promise.all(['key-1', 'key-2'].map(id => request(`/api/passkeys/${id}`, { method: 'DELETE', cookie: session.cookie })));
    expect(results.map(response => response.status).sort()).toEqual([200, 409]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM passkeys').first<{ count: number }>())!.count).toBe(1);
  });
});

describe('sessions, origin and API boundary', () => {
  it('rejects unknown and expired sessions', async () => {
    expect((await request('/api/me', { cookie: `${SESSION_COOKIE}=unknown` })).status).toBe(401);
    const expired = await seedSession(SESSION_LIFETIME + 1);
    expect((await request('/api/me', { cookie: expired.cookie })).status).toBe(401);
  });
  it('slides after one hour only, with a 400 day lifetime', async () => {
    const fresh = await seedSession();
    const response = await request('/api/me', { cookie: fresh.cookie });
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect((await env.DB.prepare('SELECT last_seen_at FROM sessions WHERE id = ?').bind(fresh.id).first<{ last_seen_at: number }>())!.last_seen_at).toBe(fresh.seen);
    const old = await seedSession(SESSION_REFRESH + 5000);
    const extended = await request('/api/me', { cookie: old.cookie });
    expect(extended.status).toBe(200);
    expect(cookie(extended, SESSION_COOKIE)).toBe(old.cookie);
    const stored = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(old.id).first<Session>();
    expect(stored!.last_seen_at).toBeGreaterThan(old.seen);
    expect(stored!.expires_at - stored!.last_seen_at).toBe(SESSION_LIFETIME);
  });
  it('logs out one session, then all sessions and pending registrations', async () => {
    const a = await seedSession(); const b = await seedSession();
    expect((await request('/api/auth/logout', { method: 'POST', cookie: a.cookie })).status).toBe(200);
    expect((await request('/api/me', { cookie: a.cookie })).status).toBe(401);
    expect((await request('/api/me', { cookie: b.cookie })).status).toBe(200);
    await request('/api/passkeys/options', { method: 'POST', cookie: b.cookie });
    expect((await request('/api/auth/logout-all', { method: 'POST', cookie: b.cookie })).status).toBe(200);
    expect((await request('/api/me', { cookie: b.cookie })).status).toBe(401);
    expect(await env.DB.prepare('SELECT * FROM webauthn_challenges').first()).toBeNull();
  });
  it('requires an exact Origin for mutations including login/setup', async () => {
    const session = await seedSession();
    for (const hostile of [null, 'https://evil.example', `${origin}.evil.example`, 'null']) {
      for (const path of ['/api/auth/logout', '/api/auth/setup/options', '/api/auth/login/options', '/api/tokens/ios']) {
        expect((await request(path, { method: 'POST', origin: hostile, cookie: session.cookie, body: {} })).status).toBe(403);
      }
    }
    expect((await request('/api/me', { cookie: session.cookie, origin: null })).status).toBe(200);
    expect((await request('/api/auth/logout', { method: 'POST', cookie: session.cookie })).status).toBe(200);
  });
  it('protects all unlisted API routes, methods, and token-adjacent paths', async () => {
    for (const path of ['/api', '/api/me', '/api/items', '/api/passkeys', '/api/tokens', '/api/auth/unknown', '/api/ingest/other', '/mcp/other']) {
      expect((await request(path)).status).toBe(401);
      expect((await request(path, { method: 'POST', origin: null })).status).toBe(401);
    }
    expect((await request('/api/auth/status', { method: 'POST' })).status).toBe(401);
    expect((await request('/api/auth/login/verify')).status).toBe(401);
    const session = await seedSession();
    expect((await request('/api/unimplemented', { cookie: session.cookie })).status).toBe(404);
    expect((await request('/api/ingest', { cookie: session.cookie })).status).toBe(401);
    expect((await request('/mcp', { cookie: session.cookie })).status).toBe(401);
  });
});

describe('failure throttling', () => {
  it('admits at most ten of forty concurrent incorrect passphrases, including in-flight checks', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let comparing = 0;
    const compare = vi.spyOn(cryptoUtils, 'secretEqual').mockImplementation(async () => {
      if (++comparing === FAILURE_LIMIT) release();
      await pending;
      return false;
    });
    try {
      const responses = await Promise.all(Array.from({ length: 40 }, () =>
        request('/api/auth/setup/options', { method: 'POST', body: { secret: 'wrong' } })));
      expect(compare).toHaveBeenCalledTimes(FAILURE_LIMIT);
      expect(responses.filter(response => response.status === 401)).toHaveLength(FAILURE_LIMIT);
      expect(responses.filter(response => response.status === 429)).toHaveLength(40 - FAILURE_LIMIT);
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM auth_failures').first()).toEqual({ count: FAILURE_LIMIT });
    } finally { compare.mockRestore(); }
  });
  it('releases successful passphrase, registration and login reservations', async () => {
    for (let i = 0; i < FAILURE_LIMIT + 1; i++) expect((await setupOptions()).status).toBe(200);
    registrationSuccess();
    const setup = await setupOptions();
    expect((await request('/api/auth/setup/verify', {
      method: 'POST', cookie: cookie(setup, CHALLENGE_COOKIE), body: { response: {} },
    })).status).toBe(201);
    authenticationSuccess();
    const login = await request('/api/auth/login/options', { method: 'POST' });
    expect((await request('/api/auth/login/verify', {
      method: 'POST', cookie: cookie(login, CHALLENGE_COOKIE), body: { response: { id: 'new-credential' } },
    })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM auth_failures').first()).toEqual({ count: 0 });
  });
  it('blocks after ten setup failures, isolates IPs and releases after the window', async () => {
    for (let i = 0; i < FAILURE_LIMIT; i++) expect((await request('/api/auth/setup/options', { method: 'POST', body: { secret: 'wrong' } })).status).toBe(401);
    const blocked = await setupOptions();
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await request('/api/auth/login/options', { method: 'POST' })).status).toBe(429);
    expect((await request('/api/auth/setup/options', { method: 'POST', ip: '192.0.2.2', body: { secret: setupSecret } })).status).toBe(200);
    await env.DB.prepare('UPDATE auth_failures SET created_at = ?').bind(Date.now() - FAILURE_WINDOW - 1).run();
    expect((await setupOptions()).status).toBe(200);
  });
  it('counts login signature failures in the same IP bucket as setup failures', async () => {
    for (let i = 0; i < FAILURE_LIMIT; i++) expect((await request('/api/auth/login/verify', { method: 'POST', body: {} })).status).toBe(401);
    expect((await request('/api/auth/login/verify', { method: 'POST', body: {} })).status).toBe(429);
    expect((await setupOptions()).status).toBe(429);
  });
});

describe('challenge issuance limits', () => {
  it.each(['/api/auth/login/options', '/api/auth/setup/options'])('limits %s to twenty per IP per minute', async path => {
    const options = { method: 'POST', body: { secret: setupSecret } };
    for (let i = 0; i < OPTIONS_LIMIT; i++) expect((await request(path, options)).status).toBe(200);
    const blocked = await request(path, options);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(blocked.headers.get('Set-Cookie')).toBeNull();
    expect((await request(path, { ...options, ip: '192.0.2.2' })).status).toBe(200);
    await env.DB.prepare('UPDATE auth_options SET created_at = ?').bind(Date.now() - OPTIONS_WINDOW - 1).run();
    expect((await request(path, options)).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM auth_options').first()).toEqual({ count: 1 });
  });
  it('shares the options limit across setup/login and enforces it on concurrent requests', async () => {
    const responses = await Promise.all(Array.from({ length: 40 }, () => request('/api/auth/login/options', { method: 'POST' })));
    expect(responses.filter(response => response.status === 200)).toHaveLength(OPTIONS_LIMIT);
    expect(responses.filter(response => response.status === 429)).toHaveLength(40 - OPTIONS_LIMIT);
    expect((await setupOptions()).status).toBe(429);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM webauthn_challenges').first()).toEqual({ count: OPTIONS_LIMIT });
  });
  async function fillChallenges(count: number) {
    await env.DB.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < ?)
      INSERT INTO webauthn_challenges(id_hash,challenge,purpose,expires_at)
      SELECT 'seed-' || x,'test','login',? FROM n`).bind(count, Date.now() + 300_000).run();
  }
  it.each(['/api/auth/login/options', '/api/auth/setup/options'])('caps outstanding challenges for %s and prunes expired rows', async path => {
    await fillChallenges(CHALLENGE_LIMIT);
    const options = { method: 'POST', body: { secret: setupSecret } };
    const blocked = await request(path, options);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Set-Cookie')).toBeNull();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM webauthn_challenges').first()).toEqual({ count: CHALLENGE_LIMIT });
    await env.DB.prepare('UPDATE webauthn_challenges SET expires_at = 0').run();
    expect((await request(path, options)).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM webauthn_challenges').first()).toEqual({ count: 1 });
  });
  it('atomically caps challenges across concurrent requests from different IPs', async () => {
    await fillChallenges(CHALLENGE_LIMIT - 1);
    const responses = await Promise.all(Array.from({ length: 40 }, (_, i) => request(
      i % 2 ? '/api/auth/setup/options' : '/api/auth/login/options',
      { method: 'POST', ip: `192.0.2.${i + 1}`, body: { secret: setupSecret } },
    )));
    expect(responses.filter(response => response.status === 200)).toHaveLength(1);
    expect(responses.filter(response => response.status === 429)).toHaveLength(39);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM webauthn_challenges').first()).toEqual({ count: CHALLENGE_LIMIT });
  });
});

describe('API tokens', () => {
  it('stores only hashes; enforces purpose, rotation, and cookie/bearer separation', async () => {
    const session = await seedSession();
    for (const purpose of ['ios', 'extension', 'mcp']) {
      const response = await request(`/api/tokens/${purpose}`, { method: 'POST', cookie: session.cookie });
      expect(response.status).toBe(201);
      const { token } = await response.json() as { token: string };
      const stored = await env.DB.prepare('SELECT token_hash FROM api_tokens WHERE purpose = ?').bind(purpose).first<{ token_hash: string }>();
      expect(stored!.token_hash).toBe(await sha256(token));
      expect(stored!.token_hash).not.toBe(token);
      expect((await request('/api/ingest', { method: 'POST', origin: null, bearer: token, body: {} })).status).toBe(purpose === 'mcp' ? 403 : 400);
      expect((await request('/mcp', { method: 'POST', origin: null, bearer: token })).status).toBe(purpose === 'mcp' ? 415 : 403);
      expect((await request('/api/me', { bearer: token })).status).toBe(401);
      const rotation = await request(`/api/tokens/${purpose}`, { method: 'POST', cookie: session.cookie });
      const replacement = await rotation.json() as { token: string };
      expect(replacement.token).not.toBe(token);
      expect((await request(purpose === 'mcp' ? '/mcp' : '/api/ingest', { bearer: token })).status).toBe(401);
      expect((await request(purpose === 'mcp' ? '/mcp' : '/api/ingest', { bearer: replacement.token })).status).toBe(405);
      const list = await request('/api/tokens', { cookie: session.cookie });
      const listText = await list.text();
      expect(listText).not.toContain('token_hash'); expect(listText).not.toContain(replacement.token);
    }
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM api_tokens').first<{ count: number }>())!.count).toBe(3);
    expect((await request('/mcp', { bearer: randomToken() })).status).toBe(401);
    expect((await request('/api/tokens/other', { method: 'POST', cookie: session.cookie })).status).toBe(400);
  });
});

describe('mobile PKCE auth and bearer sessions', () => {
  it('exchanges a one-time PKCE code for a bearer session and allows native API access without Origin', async () => {
    const webSession = await seedSession();
    const verifier = `${randomToken()}${randomToken().slice(0, 16)}`;
    const challenge = await sha256Base64Url(verifier);

    const issued = await request('/api/auth/mobile/code', {
      method: 'POST', cookie: webSession.cookie, body: { code_challenge: challenge },
    });
    expect(issued.status).toBe(201);
    const { code } = await issued.json() as { code: string };
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const exchanged = await request('/api/auth/mobile/exchange', {
      method: 'POST', origin: null, body: { code, code_verifier: verifier },
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get('Set-Cookie')).toBeNull();
    const { token, expires_at } = await exchanged.json() as { token: string; expires_at: number };
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expires_at).toBeGreaterThan(Date.now());

    // Stored hashed only.
    const row = await env.DB.prepare('SELECT * FROM sessions WHERE token_hash = ?').bind(await sha256(token)).first<Session>();
    expect(row).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain(token);

    // Replay of the same code fails.
    expect((await request('/api/auth/mobile/exchange', {
      method: 'POST', origin: null, body: { code, code_verifier: verifier },
    })).status).toBe(401);

    // Native client calls read & mutation APIs without Origin.
    expect((await request('/api/me', { origin: null, bearer: token })).status).toBe(200);
    expect((await request('/api/items', { origin: null, bearer: token })).status).toBe(200);
    expect((await request('/api/lists', {
      method: 'POST', origin: null, bearer: token, body: { name: 'iOS', icon: '📱', description: 'Mobile' },
    })).status).toBe(201);

    // Bearer session cannot call cookie-only code issuance or token-scoped endpoints.
    expect((await request('/api/auth/mobile/code', {
      method: 'POST', origin: null, bearer: token, body: { code_challenge: challenge },
    })).status).toBe(403);
    expect((await request('/api/ingest', { method: 'POST', origin: null, bearer: token, body: {} })).status).toBe(401);
    expect((await request('/mcp', { method: 'POST', origin: null, bearer: token })).status).toBe(401);

    // Cross-origin browser spoofing with a bearer token is rejected.
    expect((await request('/api/me', { origin: 'https://evil.example', bearer: token })).status).toBe(403);
    expect((await request('/api/auth/mobile/exchange', {
      method: 'POST', origin: 'https://evil.example', body: { code, code_verifier: verifier },
    })).status).toBe(403);

    // Bearer logout revokes only that session without setting cookies.
    const logout = await request('/api/auth/logout', { method: 'POST', origin: null, bearer: token });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('Set-Cookie')).toBeNull();
    expect((await request('/api/me', { origin: null, bearer: token })).status).toBe(401);
    expect((await request('/api/me', { cookie: webSession.cookie })).status).toBe(200);
  });

  it('rejects wrong verifier, expired codes, and concurrent code replay', async () => {
    const webSession = await seedSession();
    const verifier = `${randomToken()}abcdefghijkl`;
    const challenge = await sha256Base64Url(verifier);

    expect((await request('/api/auth/mobile/code', {
      method: 'POST', cookie: webSession.cookie, body: { code_challenge: 'too-short' },
    })).status).toBe(400);

    // Wrong verifier consumes the one-time code and returns 401.
    const badAttemptCode = (await (await request('/api/auth/mobile/code', {
      method: 'POST', cookie: webSession.cookie, body: { code_challenge: challenge },
    })).json() as { code: string }).code;
    expect((await request('/api/auth/mobile/exchange', {
      method: 'POST', origin: null, body: { code: badAttemptCode, code_verifier: `${randomToken()}wrongwrong12` },
    })).status).toBe(401);
    expect((await request('/api/auth/mobile/exchange', {
      method: 'POST', origin: null, body: { code: badAttemptCode, code_verifier: verifier },
    })).status).toBe(401);

    // Expired code is rejected.
    const expiredCode = (await (await request('/api/auth/mobile/code', {
      method: 'POST', cookie: webSession.cookie, body: { code_challenge: challenge },
    })).json() as { code: string }).code;
    await env.DB.prepare('UPDATE mobile_auth_codes SET expires_at = ?').bind(Date.now() - MOBILE_CODE_LIFETIME).run();
    expect((await request('/api/auth/mobile/exchange', {
      method: 'POST', origin: null, body: { code: expiredCode, code_verifier: verifier },
    })).status).toBe(401);

    // Concurrent exchange succeeds at most once.
    const raceCode = (await (await request('/api/auth/mobile/code', {
      method: 'POST', cookie: webSession.cookie, body: { code_challenge: challenge },
    })).json() as { code: string }).code;
    const raceResults = await Promise.all([0, 1].map(() => request('/api/auth/mobile/exchange', {
      method: 'POST', origin: null, body: { code: raceCode, code_verifier: verifier },
    })));
    expect(raceResults.map(r => r.status).sort()).toEqual([200, 401]);
  });

  it('slides bearer sessions without Set-Cookie and revokes them on logout-all', async () => {
    const mobile = await seedSession(SESSION_REFRESH + 5000);
    const web = await seedSession();
    const challenge = await sha256Base64Url(`${randomToken()}abcdefghijkl`);
    await request('/api/auth/mobile/code', {
      method: 'POST', cookie: web.cookie, body: { code_challenge: challenge },
    });

    const extended = await request('/api/me', { origin: null, bearer: mobile.token });
    expect(extended.status).toBe(200);
    expect(extended.headers.get('Set-Cookie')).toBeNull();
    const stored = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(mobile.id).first<Session>();
    expect(stored!.last_seen_at).toBeGreaterThan(mobile.seen);

    expect((await request('/api/auth/logout-all', { method: 'POST', cookie: web.cookie })).status).toBe(200);
    expect((await request('/api/me', { origin: null, bearer: mobile.token })).status).toBe(401);
    expect(await env.DB.prepare('SELECT * FROM mobile_auth_codes').first()).toBeNull();
  });
});
