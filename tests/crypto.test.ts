import { describe, expect, it } from 'vitest';
import { encrypt, decrypt, toBase64, fromBase64, secretEqual } from '../src/server/crypto';

const key = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));
describe('AES-256-GCM', () => {
  it('round-trips UTF-8 and generates a fresh IV for each encryption', async () => {
    const secret = key(); const plaintext = 'test-api-key-日本語';
    const first = await encrypt(plaintext, secret); const second = await encrypt(plaintext, secret);
    expect(first).not.toBe(second); expect(first).not.toContain(plaintext);
    expect(await decrypt(first, secret)).toBe(plaintext); expect(await decrypt(second, secret)).toBe(plaintext);
  });
  it('rejects tampering, different keys, invalid versions and malformed keys', async () => {
    const secret = key(); const encrypted = await encrypt('test-key', secret);
    const [version, iv, ciphertext] = encrypted.split('.');
    const bytes = fromBase64(ciphertext); bytes[0] ^= 1;
    await expect(decrypt(`${version}.${iv}.${toBase64(bytes)}`, secret)).rejects.toThrow();
    await expect(decrypt(encrypted, key())).rejects.toThrow();
    await expect(decrypt(encrypted.replace('v1.', 'v2.'), secret)).rejects.toThrow();
    await expect(encrypt('x', toBase64(new Uint8Array(16)))).rejects.toThrow('32 bytes');
    await expect(encrypt('x', 'not base64!')).rejects.toThrow();
  });
  it('compares setup secrets, including length and Unicode differences', async () => {
    expect(await secretEqual('test-secret', 'test-secret')).toBe(true);
    expect(await secretEqual('test-secret-long', 'test-secret')).toBe(false);
    expect(await secretEqual('合言葉', '合言葉')).toBe(true);
    expect(await secretEqual('合言葉', '違う')).toBe(false);
  });
});
