import { timingSafeEqual } from 'node:crypto';

const encoder = new TextEncoder();

export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

export function randomToken(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return toBase64(new Uint8Array(bytes));
}

export async function sha256Base64Url(value: string): Promise<string> {
  return (await sha256(value)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function secretEqual(value: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(value)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

async function encryptionKey(secret: string): Promise<CryptoKey> {
  const bytes = fromBase64(secret);
  if (bytes.byteLength !== 32) throw new Error('ENCRYPTION_KEY must decode to 32 bytes');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encrypt(plaintext: string, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode('linkshelf:api-key:v1') },
    await encryptionKey(secret), encoder.encode(plaintext),
  );
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`;
}

export async function decrypt(value: string, secret: string): Promise<string> {
  const [version, iv, ciphertext, extra] = value.split('.');
  if (version !== 'v1' || !iv || !ciphertext || extra !== undefined) throw new Error('Invalid ciphertext');
  const nonce = fromBase64(iv);
  if (nonce.byteLength !== 12) throw new Error('Invalid nonce');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: encoder.encode('linkshelf:api-key:v1') },
    await encryptionKey(secret), fromBase64(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}
