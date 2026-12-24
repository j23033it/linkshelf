import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, readAiTestResult } from '../src/client/api';

afterEach(() => vi.restoreAllMocks());
const failure = { ok: false, error: 'usage_unrecognized', reason: 'usage_unrecognized', http_status: 200, duration_ms: 1234,
  unknown_usage_paths: ['usageMetadata.cost'], content: 'private-body', key: 'private-key' };

describe('connection-test diagnostics at the client API boundary', () => {
  it('retains only safe diagnostics across non-2xx API responses for the settings screen', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(failure, { status: 502 }));
    try { await api('/api/settings/ai/test', 'POST'); expect.unreachable(); }
    catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).aiTestResult).toEqual({ ok: false, reason: 'usage_unrecognized', http_status: 200, duration_ms: 1234, unknown_usage_paths: ['usageMetadata.cost'] });
      expect(JSON.stringify(error)).not.toContain('private-body'); expect(JSON.stringify(error)).not.toContain('private-key');
    }
  });
  it('ignores diagnostics on unrelated API failures', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(failure, { status: 502 }));
    await expect(api('/api/items')).rejects.toMatchObject({ aiTestResult: undefined });
  });
  it('validates reason/status/duration and bounds field paths before displaying them', () => {
    for (const extra of [{ reason: 'private\ntext' }, { http_status: 0 }, { duration_ms: -1 }, { duration_ms: Infinity }, { unknown_usage_paths: {} }]) {
      expect(readAiTestResult({ ...failure, ...extra })).toBeUndefined();
    }
    expect(readAiTestResult({ ...failure, unknown_usage_paths: ['usageMetadata.<script>', 'private-value', ...Array(30).fill('usageMetadata.cost')] })?.unknown_usage_paths).toHaveLength(16);
  });
});
