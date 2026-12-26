// Reads are replaceable, unlike mutations guarded by useAction's click lock.
// Starting a newer read always runs it and makes every older result irrelevant.
export function latestRead(state: (busy: boolean, error?: unknown) => void) {
  let generation = 0;
  return {
    async run<T>(request: (current: () => boolean) => Promise<T>, apply: (value: T) => void) {
      const version = ++generation;
      state(true);
      try { const value = await request(() => version === generation); if (version === generation) { apply(value); state(false); } }
      catch (error) { if (version === generation) state(false, error); }
    },
    cancel() { generation++; },
  };
}
// A detail view marks each item read once. Re-renders and "mark unread" within
// the same view must not send again; failures are intentionally ignored.
export type ReadMarker = {
  (id: string): boolean;
  wait(id: string): Promise<void>;
};
export function markReadOnce(send: (id: string) => Promise<unknown>): ReadMarker {
  const sent = new Set<string>(), pending = new Map<string, Promise<void>>();
  const mark = (id: string) => {
    if (sent.has(id)) return false;
    sent.add(id);
    pending.set(id, send(id).then(() => undefined, () => undefined));
    return true;
  };
  return Object.assign(mark, { wait: (id: string) => pending.get(id) ?? Promise.resolve() });
}
// Auto-read uses only the first item response in a detail view. If that item is
// already read the opportunity is spent, so a later "mark unread" or a revision
// reload never sends a POST. "Mark unread" waits for an in-flight POST so its
// DELETE cannot be overtaken.
export type AutoRead = { firstLoad(id: string, readAt: number | null, watermark?: { from: [number, string]; to: [number, string]; ids: string[] } | null): boolean; wait(): Promise<void> };
export function autoReadOnce(send: (id: string, watermark?: { from: [number, string]; to: [number, string]; ids: string[] } | null) => Promise<unknown>): AutoRead {
  let currentWatermark: { from: [number, string]; to: [number, string]; ids: string[] } | null | undefined;
  const mark = markReadOnce(id => currentWatermark === undefined ? send(id) : send(id, currentWatermark));
  let used = false, marked: string | null = null;
  return {
    firstLoad(id, readAt, watermark) {
      currentWatermark = watermark;
      if (used) return false;
      used = true;
      if (readAt !== null || !mark(id)) return false;
      marked = id;
      return true;
    },
    wait() { return marked === null ? Promise.resolve() : mark.wait(marked); },
  };
}
export const FRESH_FOR = 60_000;
export const isStale = (updatedAt: number, now = Date.now()) => now - updatedAt >= FRESH_FOR;

export type ChangeClock = { readonly value: number; begin(): void; commit(): void };
export function changeClock(): ChangeClock {
  let value = 0;
  return { get value() { return value; }, begin() { value++; }, commit() { value++; } };
}

export function onVisible(target: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>, refresh: () => void) {
  let hidden = target.hidden;
  const changed = () => { const returning = hidden && !target.hidden; hidden = target.hidden; if (returning) refresh(); };
  target.addEventListener('visibilitychange', changed);
  return () => target.removeEventListener('visibilitychange', changed);
}
