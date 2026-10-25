import { Hono } from 'hono';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON,
  type AuthenticatorTransport,
} from '@simplewebauthn/server';
import { fromBase64, secretEqual, toBase64 } from '../crypto';
import type { AppEnv, Passkey } from '../types';
import { saveChallenge, consumeChallenge } from './challenges';
import { failure, limitOptions, reserveAttempt, releaseAttempt } from './rate-limit';
import { issueSession } from './session';

export const authRoutes = new Hono<AppEnv>();
export const passkeyRoutes = new Hono<AppEnv>();

export async function hasPasskeys(db: D1Database): Promise<boolean> {
  return !!await db.prepare('SELECT id FROM passkeys LIMIT 1').first();
}

function transports(row: Passkey): AuthenticatorTransport[] {
  return JSON.parse(row.transports) as AuthenticatorTransport[];
}

// Only verification of untrusted WebAuthn input is caught; database errors remain 500s.
async function registration(c: Parameters<typeof issueSession>[0], setup: boolean) {
  if (setup && await hasPasskeys(c.env.DB)) return c.json({ error: 'setup_closed' }, 403);
  const attempt = await reserveAttempt(c);
  if (typeof attempt !== 'string') return attempt;
  const challenge = await consumeChallenge(c, setup ? 'setup' : 'register', setup ? null : c.get('session').id);
  if (!challenge) return failure(c);
  const body = await c.req.json<{ response: RegistrationResponseJSON; name?: string }>();
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: body.response, expectedChallenge: challenge,
      expectedOrigin: c.env.APP_ORIGIN, expectedRPID: c.env.RP_ID, requireUserVerification: true,
    });
  } catch { return failure(c); }
  if (!result.verified || !result.registrationInfo) return failure(c);
  const credential = result.registrationInfo.credential;
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 100) : 'Passkey';
  const id = crypto.randomUUID();
  // Setup count is checked again inside the INSERT to close a registration race.
  const inserted = await c.env.DB.prepare(`INSERT INTO passkeys
    (id,credential_id,public_key,sign_count,transports,name,created_at)
    SELECT ?,?,?,?,?,?,? WHERE ${setup ? 'NOT EXISTS (SELECT 1 FROM passkeys)' : 'EXISTS (SELECT 1 FROM sessions WHERE id = ? AND expires_at > ?)'}
    ON CONFLICT(credential_id) DO NOTHING RETURNING id`)
    .bind(id, credential.id, toBase64(credential.publicKey), credential.counter,
      JSON.stringify(credential.transports ?? []), name, Date.now(),
      ...(!setup ? [c.get('session').id, Date.now()] : [])).first();
  await releaseAttempt(c, attempt);
  if (!inserted) return c.json({ error: 'registration_conflict' }, 409);
  if (setup) await issueSession(c);
  return c.json({ ok: true }, 201);
}

authRoutes.post('/setup/options', async c => {
  const blocked = await limitOptions(c);
  if (blocked) return blocked;
  if (await hasPasskeys(c.env.DB)) return c.json({ error: 'setup_closed' }, 403);
  const body = await c.req.json<{ secret?: unknown }>();
  if (!c.env.SETUP_SECRET) return c.json({ error: 'setup_unavailable' }, 503);
  const attempt = await reserveAttempt(c);
  if (typeof attempt !== 'string') return attempt;
  if (typeof body.secret !== 'string' || !await secretEqual(body.secret, c.env.SETUP_SECRET)) return failure(c);
  await releaseAttempt(c, attempt);
  const options = await generateRegistrationOptions({
    rpName: 'linkshelf', rpID: c.env.RP_ID, userName: 'linkshelf',
    userID: new TextEncoder().encode('linkshelf-owner'),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const limited = await saveChallenge(c, options.challenge, 'setup');
  if (limited) return limited;
  return c.json(options);
});
authRoutes.post('/setup/verify', c => registration(c, true));

authRoutes.post('/login/options', async c => {
  const blocked = await limitOptions(c);
  if (blocked) return blocked;
  const options = await generateAuthenticationOptions({ rpID: c.env.RP_ID, userVerification: 'required' });
  const limited = await saveChallenge(c, options.challenge, 'login');
  if (limited) return limited;
  return c.json(options);
});
authRoutes.post('/login/verify', async c => {
  const attempt = await reserveAttempt(c);
  if (typeof attempt !== 'string') return attempt;
  const challenge = await consumeChallenge(c, 'login');
  if (!challenge) return failure(c);
  const body = await c.req.json<{ response: AuthenticationResponseJSON }>();
  if (typeof body.response?.id !== 'string') return failure(c);
  const row = await c.env.DB.prepare('SELECT * FROM passkeys WHERE credential_id = ?').bind(body.response.id).first<Passkey>();
  if (!row) return failure(c);
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: body.response, expectedChallenge: challenge, expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID, requireUserVerification: true,
      credential: { id: row.credential_id, publicKey: fromBase64(row.public_key), counter: row.sign_count, transports: transports(row) },
    });
  } catch { return failure(c); }
  if (!result.verified) return failure(c);
  const updated = await c.env.DB.prepare(`UPDATE passkeys SET sign_count = ?, last_used_at = ?
    WHERE id = ? AND sign_count = ? RETURNING id`)
    .bind(result.authenticationInfo.newCounter, Date.now(), row.id, row.sign_count).first();
  if (!updated) return failure(c);
  await releaseAttempt(c, attempt);
  await issueSession(c);
  return c.json({ ok: true });
});

passkeyRoutes.get('/', async c => {
  const rows = await c.env.DB.prepare('SELECT id,name,created_at,last_used_at FROM passkeys ORDER BY created_at').all();
  return c.json(rows.results);
});
passkeyRoutes.post('/options', async c => {
  const blocked = await limitOptions(c);
  if (blocked) return blocked;
  const keys = await c.env.DB.prepare('SELECT * FROM passkeys').all<Passkey>();
  const options = await generateRegistrationOptions({
    rpName: 'linkshelf', rpID: c.env.RP_ID, userName: 'linkshelf',
    userID: new TextEncoder().encode('linkshelf-owner'), attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: keys.results.map(row => ({ id: row.credential_id, transports: transports(row) })),
  });
  const limited = await saveChallenge(c, options.challenge, 'register', c.get('session').id);
  if (limited) return limited;
  return c.json(options);
});
passkeyRoutes.post('/verify', c => registration(c, false));
passkeyRoutes.patch('/:id', async c => {
  const { name } = await c.req.json<{ name?: unknown }>();
  if (typeof name !== 'string' || !name.trim() || name.length > 100) return c.json({ error: 'invalid_name' }, 400);
  const row = await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? RETURNING id')
    .bind(name.trim(), c.req.param('id')).first();
  return row ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404);
});
passkeyRoutes.delete('/:id', async c => {
  const row = await c.env.DB.prepare(`DELETE FROM passkeys
    WHERE id = ? AND (SELECT COUNT(*) FROM passkeys) > 1 RETURNING id`).bind(c.req.param('id')).first();
  return row ? c.json({ ok: true }) : c.json({ error: 'last_passkey_or_not_found' }, 409);
});
