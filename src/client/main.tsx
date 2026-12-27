import { dailyCard, hiddenDay, hideDay, resurfaceKey, type Resurface } from './resurface';
import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, errorMessage, useAction, useRead, type CardItem, type List, type Tag, type Usage } from './api';
import { strings as s } from './strings';
import { Auth, MobileAuth, Settings, type AuthStatus } from './account';
import { Browse, expireArchived, expireFiltered, type ArchiveAction, type ArchiveEvent, libraryNeedsFetch, recordPatch, removeItems, type BrowseCache, type ItemOverlay, type ItemPatch } from './browse';
import { Detail, SaveSheet } from './detail';
import { ErrorMessage, Icon } from './ui';
import { useRouter } from './router';
import './style.css';
import { onVisible } from './reads';
import { browseKey, readOrder, writeOrder, type ItemOrder } from './order';
import type { Navigation } from './reading';

export function App() {
  const [navigation, setNavigation] = useState<Navigation | null>(null);
  const [order, setOrder] = useState<ItemOrder>(() => readOrder());
  const [notice, setNotice] = useState(false);
  const switching = useRef<{ search: string } | null>(null);
  function changeOrder(value: ItemOrder, search: string) {
    if (value === order) return;
    switching.current = { search };
    cache.current = new Map();
    setNotice(false);
    setOrder(value);
    writeOrder(value);
  }
  useEffect(() => { switching.current = null; }, [order]);
  const [status, setStatus] = useState<AuthStatus | null>(null), [usage, setUsage] = useState<Usage | null>(null), [tags, setTags] = useState<Tag[]>([]), [lists, setLists] = useState<List[]>([]);
  const library = useRead(), refreshedAt = useRef(0), shared = useRef({ revision: -1, meta: 0 });
  const [metaRevision, setMetaRevision] = useState(0), removed = useRef<Set<string>>(new Set()), [, setRemovedRevision] = useState(0);
  const [revision, setRevision] = useState(0), cache = useRef<BrowseCache>(new Map()), overlay = useRef<ItemOverlay>(new Map()), action = useAction();
  const [overlayRevision, setOverlayRevision] = useState(0);
  const { route, navigate, back } = useRouter(), detail = route.url.startsWith('/items/'), saving = route.url === '/save';
  useEffect(() => { if (route.url !== '/') setNotice(false); }, [route.url]);
  const mobileAuth = route.url === '/auth/mobile' || route.url.startsWith('/auth/mobile?');
  const base = detail || saving ? route.from ?? '/' : route.url, settings = base === '/settings';
  const id = detail ? route.url.slice(7).split('?')[0] : null;
  const daily = useRead();
  const [resurface, setResurface] = useState<Resurface | null>(null);
  const [hidden, setHidden] = useState(hiddenDay), [opened, setOpened] = useState<CardItem | null>(null);
  function dismiss(card: CardItem | null) {
    if (!resurface) return;
    hideDay(resurface.day);
    setHidden(resurface.day);
    setOpened(card);
  }
  useLayoutEffect(() => {
    if (opened && id !== opened.id) setOpened(null);
    if (id && id === resurface?.item?.id && hidden !== resurface.day) dismiss(resurface.item);
  }, [id, resurface]);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === resurfaceKey) setHidden(event.newValue); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const featured = dailyCard(resurface, hidden, opened, id);
  const tabs = [{ path: '/', name: s.home, icon: 'home' }, { path: '/lists', name: s.lists, icon: 'lists' }, { path: '/tags', name: s.tags, icon: 'tags' }, { path: '/settings', name: s.settings, icon: 'settings' }];
  const active = (path: string) => path === '/' ? base === '/' || base.startsWith('/?') : base.startsWith(path);
  const [archiveEvent, setArchiveEvent] = useState<ArchiveEvent | null>(null);
  const pending = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState(new Set<string>());
  const [quickError, setQuickError] = useState<{ message: string } | null>(null);
  useEffect(() => {
    if (!quickError) return;
    const timer = setTimeout(() => setQuickError(null), 6000);
    return () => clearTimeout(timer);
  }, [quickError]);
  async function runQuick(id: string, task: (current: () => boolean) => Promise<void>) {
    const active = pending.current;
    if (active.has(id)) return;
    active.add(id);
    setBusyIds(new Set(active));
    const current = () => active === pending.current && !removed.current.has(id);
    try { await task(current); }
    catch (error) { if (current()) setQuickError({ message: errorMessage(error) }); }
    finally {
      active.delete(id);
      if (active === pending.current) setBusyIds(new Set(active));
    }
  }
  type Change = { id: string; archived: boolean; wasUnread: boolean };
  const [toast, setToast] = useState<Change | null>(null);
  const [update, setUpdate] = useState<{ id: string; archived_at?: number | null; read_at?: number | null; favorited_at?: number | null } | null>(null);
  const toastBusy = !!toast && busyIds.has(toast.id);
  useEffect(() => {
    if (!toast || toastBusy || quickError) return;
    const timer = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(timer);
  }, [toast, toastBusy, quickError]);
  const patched = (patch: ItemPatch) => {
    recordPatch(overlay.current, patch);
    setOpened(card => card?.id === patch.id ? { ...card, ...patch.values } : card);
    setResurface(current => current?.item?.id === patch.id ? { ...current, item: { ...current.item, ...patch.values } } : current);
    expireFiltered(cache.current);
    const { archived } = patch.values;
    if (archived !== undefined) {
      expireArchived(cache.current);
      setArchiveEvent(previous => ({ seq: (previous?.seq ?? 0) + 1, id: patch.id, archived }));
    }
    setOverlayRevision(value => value + 1);
  };
  async function saveArchive(id: string, archived: boolean, current: () => boolean, restoreUnread = false) {
    const result = await api<{ archived: boolean; archived_at: number | null; read: boolean; read_at: number | null; has_unread_addenda: boolean }>(
      '/api/items/' + id + '/archive', 'PUT', { archived, ...(restoreUnread && { restore_unread: true }) });
    if (!current()) return;
    setUpdate({ id, archived_at: result.archived_at, read_at: result.read_at });
    patched({ id, values: { archived: result.archived, read: result.read, has_unread_addenda: result.has_unread_addenda } });
  }
  const archive: ArchiveAction = (id, archived, wasUnread, done) => void runQuick(id, async current => {
    await saveArchive(id, archived, current);
    if (!current()) return;
    setToast({ id, archived, wasUnread });
    done?.();
  });
  const undo = (change: Change) => void runQuick(change.id, async current => {
    const { id, archived, wasUnread } = change;
    setQuickError(null);
    await saveArchive(id, !archived, current, archived && wasUnread);
    setToast(value => value === change ? null : value);
  });
  const star = (item: CardItem) => void runQuick(item.id, async current => {
    const result = await api<{ favorited_at: number | null }>('/api/items/' + item.id + '/favorite', 'PUT', { favorite: !item.favorite });
    if (!current()) return;
    setUpdate({ id: item.id, favorited_at: result.favorited_at });
    patched({ id: item.id, values: { favorite: result.favorited_at !== null } });
  });
  // Tag and list counts and usage only; the loaded lists stay as they are.
  const refreshCounts = () => setMetaRevision(value => value + 1);
  const itemsRemoved = (ids: string[]) => {
    setToast(value => value && ids.includes(value.id) ? null : value);
    removeItems(cache.current, overlay.current, removed.current, ids);
    setRemovedRevision(value => value + 1);
    refreshCounts();
  };
  function clearLibrary() {
    pending.current = new Set(); setBusyIds(new Set()); setQuickError(null);
    setToast(null); setUpdate(null);
    library.cancel(); daily.cancel(); setResurface(null); setOpened(null);
    cache.current.clear(); overlay.current.clear(); removed.current.clear();
    setUsage(null); setTags([]); setLists([]); refreshedAt.current = 0;
  }
  async function refresh() { const next = await api<AuthStatus>('/api/auth/status'); setStatus(next); if (!next.authenticated) clearLibrary(); }
  const changed = () => { for (const entry of cache.current.values()) entry.updatedAt = 0; setRevision(value => value + 1); };
  useEffect(() => { void action.run(refresh); const expired = () => { clearLibrary(); setStatus({ authenticated: false, setupRequired: false }); }; window.addEventListener('session-expired', expired); return () => window.removeEventListener('session-expired', expired); }, []);
  useEffect(() => {
    if (!status?.authenticated) { library.cancel(); return; }
    if (!libraryNeedsFetch(shared.current, revision, metaRevision, refreshedAt.current)) return;
    shared.current = { revision, meta: metaRevision }; refreshedAt.current = Date.now();
    void daily.run(() => api<Resurface>('/api/resurface'), setResurface);
    void library.run(async () => {
      const [usage, tags, lists] = await Promise.all([api<Usage>('/api/settings/ai/usage'), api<Tag[]>('/api/tags'), api<List[]>('/api/lists')]);
      return { usage, tags, lists };
    }, data => { setUsage(data.usage); setTags(data.tags); setLists(data.lists); });
  }, [status?.authenticated, revision, metaRevision, base]);
  useEffect(() => {
    if (status?.authenticated) return onVisible(document, changed);
  }, [status?.authenticated]);
  useEffect(() => { document.title = `${s.appName}${settings ? ' · ' + s.settings : ''}`; }, [settings]);
  if (!status) return <main class="auth-shell"><h1 class="brand">{s.appName}</h1><p role="status">{s.loading}</p><ErrorMessage error={action.error} />{action.error && <button onClick={() => void action.run(refresh)}>{s.retry}</button>}</main>;
  if (mobileAuth) return <MobileAuth status={status} refresh={refresh} />;
  if (!status.authenticated) return <Auth status={status} refresh={refresh} />;
  const link = (path: string, name: string, icon: string) => <a href={path} aria-current={active(path) ? 'page' : undefined} onClick={event => { event.preventDefault(); navigate(path); }}><Icon name={icon} /><span>{name}</span></a>;
  const collections = base === '/tags' || base === '/lists';
  return <div class={`app-shell ${detail ? 'with-detail' : ''} ${saving ? 'with-sheet' : ''} ${settings ? 'settings-mode' : ''}`}>
    <aside class="sidebar"><a class="brand" href="/" onClick={e => { e.preventDefault(); navigate('/'); }}>{s.appName}</a><nav aria-label={s.appName}>{tabs.slice(0, 3).map(tab => link(tab.path, tab.name, tab.icon))}{link('/search', s.search, 'search')}{link('/settings', s.settings, 'settings')}</nav><button class="sidebar-save" onClick={() => navigate('/save', base)}><Icon name="add" />{s.saveUrl}</button>{tags.length > 0 && <><h2>{s.frequentTags}</h2><div class="sidebar-tags">{tags.slice(0, 8).map(tag => <a href={'/tags/' + encodeURIComponent(tag.name)} onClick={e => { e.preventDefault(); navigate('/tags/' + encodeURIComponent(tag.name)); }}>#{tag.name}</a>)}</div></>}</aside>
    {settings ? <Settings key={base} refresh={refresh} /> : <Browse archive={archive} archiveRevision={archiveEvent?.seq ?? 0} archiveEvent={archiveEvent} star={star} busyIds={busyIds} featured={base === '/' ? featured : null} dismiss={() => dismiss(null)} setNavigation={setNavigation} key={browseKey(base, order)} order={order} changeOrder={changeOrder} switching={switching.current} notice={notice} url={base} selected={id} usage={usage} navigate={navigate} revision={revision} changed={changed} cache={cache.current} tags={tags} lists={lists} metadataError={library.error} refreshing={library.busy} refresh={changed} overlay={overlay.current} overlayRevision={overlayRevision} removed={removed.current} itemsRemoved={itemsRemoved} refreshCounts={refreshCounts} />}
    {!settings && (id ? <Detail archive={archive} update={update} actionBusy={busyIds.has(id)} from={route.from} tags={tags} paused={!!usage?.ai_paused} overlay={overlay.current} deleted={removed.current} navigation={navigation?.id === id ? navigation : null} key={id} id={id} back={back} navigate={navigate} changed={changed} removed={itemsRemoved} revision={revision} lists={lists} patched={patched} /> : <aside class="detail-placeholder"><Icon name={collections ? 'tags' : 'home'} /><p>{collections ? s.classificationHint : s.detailPrompt}</p></aside>)}
    {!detail && !saving && <div class="mobile-nav"><div class="nav-fade" /><nav class="tabbar" aria-label={s.appName}>{tabs.map(tab => link(tab.path, tab.name, tab.icon))}</nav><a class="search-button" aria-current={active('/search') ? 'page' : undefined} aria-label={s.search} href="/search" onClick={e => { e.preventDefault(); navigate('/search'); }}><Icon name="search" /></a><button class="fab" aria-label={s.saveUrl} onClick={() => navigate('/save', base)}><Icon name="add" /></button></div>}
    {quickError && <div class={`toast${toast ? ' above-undo' : ''}`} role="alert">
      {quickError.message}<button aria-label={s.close} onClick={() => setQuickError(null)}>×</button>
    </div>}
    {toast && <div class="toast" role="status">
      {toast.archived ? s.archivedToast : s.unarchivedToast}
      <button disabled={toastBusy} onClick={() => undo(toast)}>{s.undo}</button>
    </div>}
    {saving && <SaveSheet close={back} saved={() => { setNotice(order === 'oldest'); changed(); navigate('/', null, true); }} open={id => navigate('/items/' + id, base, true)} />}
  </div>;
}

render(<App />, document.getElementById('app')!);

// Updates wait for an explicit tap, preserving unsaved form fields. A returning
// PWA checks again on visibility, then reloads exactly once on controllerchange.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(registration => {
    function offer() {
      if (!registration.waiting || document.getElementById('app-update')) return;
      const banner = document.createElement('div'); banner.id = 'app-update'; banner.className = 'update-banner'; banner.setAttribute('role', 'status');
      const label = document.createElement('span'); label.textContent = s.updateReady;
      const button = document.createElement('button'); button.textContent = s.update;
      button.onclick = () => { button.disabled = true; registration.waiting?.postMessage({ type: 'SKIP_WAITING' }); };
      banner.appendChild(label); banner.appendChild(button); document.body.appendChild(banner);
    }
    offer(); registration.addEventListener('updatefound', () => registration.installing?.addEventListener('statechange', offer));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { offer(); void registration.update().catch(() => {}); } });
    let reloaded = false; const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
  }).catch(() => {}); });
}
