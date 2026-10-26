// Reads are replaceable, unlike mutations guarded by useAction's click lock.
// Starting a newer read always runs it and makes every older result irrelevant.
export function latestRead(state: (busy: boolean, error?: unknown) => void) {
  let generation = 0;
  return {
    async run<T>(request: () => Promise<T>, apply: (value: T) => void) {
      const version = ++generation;
      state(true);
      try { const value = await request(); if (version === generation) { apply(value); state(false); } }
      catch (error) { if (version === generation) state(false, error); }
    },
    cancel() { generation++; },
  };
}
export const FRESH_FOR = 60_000;
export const isStale = (updatedAt: number, now = Date.now()) => now - updatedAt >= FRESH_FOR;

export function onVisible(target: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>, refresh: () => void) {
  let hidden = target.hidden;
  const changed = () => { const returning = hidden && !target.hidden; hidden = target.hidden; if (returning) refresh(); };
  target.addEventListener('visibilitychange', changed);
  return () => target.removeEventListener('visibilitychange', changed);
}
