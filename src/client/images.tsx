import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { strings as s } from './strings';

export function imageUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((url): url is string => {
    if (typeof url !== 'string') return false;
    try { return new URL(url).protocol === 'https:'; } catch { return false; }
  }))];
}

export function imageSize(value: string, size: 'small' | 'large') {
  const url = new URL(value);
  if (url.host !== 'pbs.twimg.com' || !url.pathname.startsWith('/media/')) return value;
  url.searchParams.set('name', size);
  return url.href;
}

function zoomed() {
  return (window.visualViewport?.scale ?? 1) > 1.01;
}

function ViewerImage({ url, close }: { url: string; close: () => void }) {
  const [fallback, setFallback] = useState(false);
  const large = imageSize(url, 'large'), small = imageSize(url, 'small');
  return <img alt={s.images} referrerPolicy="no-referrer" src={fallback ? small : large} onError={() => {
    if (!fallback && large !== small) setFallback(true);
    else close();
  }} />;
}

export function Images({ urls }: { urls: unknown }) {
  const [failed, setFailed] = useState<string[]>([]), [all, setAll] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const images = imageUrls(urls).filter(url => !failed.includes(url));
  const index = active ? images.indexOf(active) : -1;
  const open = index >= 0;
  useLayoutEffect(() => {
    if (!open) return;
    const element = dialog.current!, button = trigger.current;
    element.showModal();
    return () => { element.close(); button?.focus({ preventScroll: true }); };
  }, [open]);
  function move(step: number) {
    if (images[index + step]) setActive(images[index + step]);
  }
  function fail(url: string) {
    setFailed(current => [...current, url]);
    if (url === active) setActive(null);
  }
  if (!images.length) return null;
  return <section><h2>{s.images}</h2>
    <div class="image-grid">{images.slice(0, all ? undefined : 4).map((url, i) =>
      <button key={url} aria-label={s.enlarge(i + 1, images.length)} onClick={event => { trigger.current = event.currentTarget; setActive(url); }}>
        <img alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" src={imageSize(url, 'small')} onError={() => fail(url)} />
      </button>)}</div>
    {!all && images.length > 4 && <button class="text-button" onClick={() => setAll(true)}>{s.showImages(images.length)}</button>}
    {open && active && <dialog class="image-view" ref={dialog} aria-label={s.images} onCancel={() => setActive(null)}
      onClick={event => { if (event.target === event.currentTarget) setActive(null); }}
      onKeyDown={event => { if (event.key === 'ArrowLeft') move(-1); if (event.key === 'ArrowRight') move(1); }}
      onTouchStart={event => {
        const touch = event.touches[0];
        start.current = event.touches.length === 1 && !zoomed() ? { x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchCancel={() => { start.current = null; }}
      onTouchEnd={event => {
        if (!start.current || zoomed()) { start.current = null; return; }
        const touch = event.changedTouches[0], dx = touch.clientX - start.current.x, dy = touch.clientY - start.current.y;
        start.current = null;
        if (Math.abs(dx) > Math.max(48, Math.abs(dy))) move(dx < 0 ? 1 : -1);
      }}>
      <button aria-label={s.close} onClick={() => setActive(null)}>×</button>
      <ViewerImage key={active} url={active} close={() => setActive(null)} />
      {images.length > 1 && <span aria-live="polite">{index + 1} / {images.length}</span>}
    </dialog>}
  </section>;
}
