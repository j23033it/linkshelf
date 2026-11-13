import { describe, expect, it } from 'vitest';
import { validateSummary } from '../src/server/ai/model';

const base = { title: '日本語の題名', points: ['要点一', '要点二', '要点三'], summary: '日本語の本文', tags: ['技術'], list_ids: [] };
const read = (hook: unknown) => validateSummary(JSON.stringify({ ...base, hook }), [], []).hook;
describe('optional summary hook', () => {
  it('normalizes valid text and ignores invalid values without rejecting the summary', () => {
    expect(read('  結論\n発見  ')).toBe('結論 発見');
    for (const value of [undefined, null, '', 'あ'.repeat(61), 42]) expect(read(value)).toBeNull();
    expect(read('😀'.repeat(60))).toBe('😀'.repeat(60));
  });
});
