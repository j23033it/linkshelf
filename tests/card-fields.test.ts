import { env } from 'cloudflare:workers';
import { listItems } from '../src/server/library';
import { describe, expect, it } from 'vitest';

describe('card fields', () => {
  it('returns a hook or point fallback and only https thumbnails', async () => {
    for (const [id, kind, detail, thumbnail, images] of [
      ['a', 'web', { hook: '結論', points: ['要点'] }, 'https://example.com/a', null],
      ['b', 'x', { points: ['要点'] }, null, '["https://example.com/x"]'],
      ['c', 'web', null, 'http://example.com/a', null],
    ] as const) await env.DB.prepare('INSERT INTO items(id,url,canonical_url,kind,source,created_at,detail_summary,thumbnail_url,image_urls) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(id, 'https://example.com/'+id, 'https://example.com/'+id, kind, 'web', 1, detail && JSON.stringify(detail), thumbnail, images ?? '[]').run();
    const result = await listItems(env.DB);
    expect(result.items.map(row => ({ id: Reflect.get(row, 'id'), hook: row.hook, thumbnail: row.thumbnail }))).toEqual([
      { id: 'c', hook: null, thumbnail: null }, { id: 'b', hook: '要点', thumbnail: 'https://example.com/x' }, { id: 'a', hook: '結論', thumbnail: 'https://example.com/a' },
    ]);
  });
});

