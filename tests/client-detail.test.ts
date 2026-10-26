import { describe, expect, it } from 'vitest';
import { itemErrorMessage } from '../src/client/detail';
import { strings as s } from '../src/client/strings';

describe('detail processing errors', () => {
  it('preserves all known fetch and AI messages', () => {
    for (const [code, message] of Object.entries(s.fetchErrors)) expect(itemErrorMessage(code, 'fetch')).toBe(message);
    for (const [code, message] of Object.entries(s.errors)) expect(itemErrorMessage(code, 'ai')).toBe(message);
  });
  it.each(['future_error_code', 'toString', '__proto__'])('uses generic copy instead of exposing unknown code %s', code => {
    expect(itemErrorMessage(code, 'fetch')).toBe(s.fetchErrorFallback);
    expect(itemErrorMessage(code, 'ai')).toBe(s.aiErrorFallback);
  });
  it('does not add a processing note without an error code', () => {
    for (const code of [null, undefined, '']) {
      expect(itemErrorMessage(code, 'fetch')).toBe('');
      expect(itemErrorMessage(code, 'ai')).toBe('');
    }
  });
});
