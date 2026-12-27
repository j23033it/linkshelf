import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { strings as s } from './strings';

export function Icon({ name }: { name: string }) {
  const paths: Record<string, string> = { home: 'm3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z',
    lists: 'M5 6h14M5 12h14M5 18h14', tags: 'M20 13 11 22 2 13V3h10l8 8zM7 7h.01',
    settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M9 3l-1 3-3 1-2 3 2 2-1 4 3 2 2-1 3 4 3-1 1-3 3-1 2-3-2-2 1-4-3-2-2 1-3-4z',
    search: 'M21 21l-5-5M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14', add: 'M12 5v14M5 12h14', back: 'm15 5-7 7 7 7',
    more: 'M5 12h.01M12 12h.01M19 12h.01', close: 'm6 6 12 12M18 6 6 18', arrow: 'M7 17 17 7M7 7h10v10',
    archive: 'M3 4h18v4H3zM5 8v12h14V8M9 12h6',
    unarchive: 'M3 4h18v4H3zM5 8v12h14V8M12 17v-6m-3 3 3-3 3 3',
    star: 'm12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5L3.6 9.8l6.5-.9z' };
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={paths[name] ?? paths.home} /></svg>;
}
export function Modal({ title, close, children }: { title: string; close: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null), returnTo = useRef(document.activeElement);
  useEffect(() => { ref.current?.showModal(); return () => { const el = returnTo.current; if (el instanceof HTMLElement && el.isConnected) el.focus(); }; }, []);
  return <dialog ref={ref} class="sheet" aria-labelledby="sheet-title" onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (ref.current && event.target === ref.current) { const r = ref.current.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close(); } }}>
    <div class="grab" /><div class="sheet-heading"><h2 id="sheet-title">{title}</h2><button type="button" class="icon-button" aria-label={s.close} onClick={close}><Icon name="close" /></button></div>{children}
  </dialog>;
}
export function ErrorMessage({ error }: { error: string }) { return error ? <p class="message error" role="alert">{error}</p> : null; }
