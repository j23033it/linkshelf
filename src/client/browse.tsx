import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, domain, useAction, useRead, type CardItem, type List, type Tag, type TagSuggestion, type Usage } from './api';
import { ErrorMessage, Icon, Modal } from './ui';
import { strings as s } from './strings';
import type { Navigate } from './router';
import { isStale } from './reads';
import { browseKey, itemParams, type ItemOrder } from './order';
import { adjustedScroll } from './resurface';
import { neighbours, refreshPages, survivingAnchor, type Navigation } from './reading';

type Page = { items: CardItem[]; next_cursor: string | null };
export type BrowseCache = Map<string, Page & { scroll: number; updatedAt: number }>;
export type ArchiveEvent = { seq: number; id: string; archived: boolean };

export function archiveNeedsRefetch(event: ArchiveEvent, items: readonly CardItem[]) {
  return !event.archived && !items.some(item => item.id === event.id);
}

export type ArchiveAction = (id: string, archived: boolean, wasUnread: boolean, done?: () => void) => void;
export type ItemPatch = { id: string; values: Partial<Pick<CardItem, 'read' | 'favorite' | 'archived' | 'has_unread_addenda'>>; pending?: boolean };
export function expireArchived(cache: BrowseCache) {
  for (const [key, entry] of cache) {
    const url = new URL(key.replace(/^(newest|oldest):/, ''), 'https://local');
    const filter = url.searchParams.get('filter');
    if (url.pathname === '/' && (!filter || filter === 'unread')) entry.updatedAt = 0;
  }
}
// Read/favorite values confirmed by the detail view during this session. They
// are overlaid when rendering so a list response that started before the change
// cannot restore the old card state.
export type ItemOverlay = Map<string, ItemPatch['values'] & { pending?: boolean }>;
export function recordPatch(overlay: ItemOverlay, patch: ItemPatch) {
  overlay.set(patch.id, { ...overlay.get(patch.id), ...patch.values, ...(patch.pending === undefined ? {} : { pending: patch.pending }) });
}
// A response can supersede only patches already present when its request began.
export function reconcileOverlay(overlay: ItemOverlay, snapshot: ItemOverlay, items: CardItem[]) {
  for (const item of items) if (!snapshot.get(item.id)?.pending && overlay.get(item.id) === snapshot.get(item.id)) overlay.delete(item.id);
}
export function overlayItems(items: CardItem[], overlay: ItemOverlay) {
  return items.map(item => { const patch = overlay.get(item.id); return patch ? { ...item, ...patch } : item; });
}
// Read/favorite changes move items in or out of filtered lists. Expire every
// cached filtered view so reopening it re-fetches through the normal staleness check.
export function expireFiltered(cache: BrowseCache) {
  for (const [url, entry] of cache) if (url.includes('filter=')) entry.updatedAt = 0;
}
// A filtered view that is still mounted when an overlay changes must be stored
// as stale on unmount, even if it created its cache entry after the change.
export function overlayNeedsRefetch(previousRevision: number, revision: number, filtered: boolean) {
  return revision !== previousRevision && filtered;
}
export function storeBrowse(cache: BrowseCache, url: string, page: { items: CardItem[]; next: string | null; scroll: number }, updatedAt: number, invalidated: boolean, overlay?: ItemOverlay) {
  if (cache.size >= 12 && !cache.has(url)) cache.delete(cache.keys().next().value!);
  const expired = invalidated || cache.get(url)?.updatedAt === 0;
  cache.set(url, { items: overlay ? overlayItems(page.items, overlay) : page.items, next_cursor: page.next, scroll: page.scroll, updatedAt: expired ? 0 : updatedAt });
}
// Deleted items are dropped locally instead of re-fetching the first page, so
// the loaded pages (and with them the scroll position) stay as they are. The id
// set also hides them from responses to requests that started before the delete.
export function withoutRemoved(items: CardItem[], removed: Set<string>) {
  return items.filter(item => !removed.has(item.id));
}
export function removeItems(cache: BrowseCache, overlay: ItemOverlay, removed: Set<string>, ids: string[]) {
  for (const id of ids) { removed.add(id); overlay.delete(id); }
  for (const entry of cache.values()) entry.items = withoutRemoved(entry.items, removed);
}
export function mergePage(current: CardItem[], incoming: CardItem[], cursor: string | null, removed: Set<string>) {
  return withoutRemoved(cursor ? [...current, ...incoming.filter(item => !current.some(i => i.id === item.id))] : incoming, removed);
}
export function hasDetailIn(url: string, ids: string[]) {
  return url.startsWith('/items/') && ids.includes(url.slice(7).split('?')[0]);
}
export function libraryNeedsFetch(shared: { revision: number; meta: number }, revision: number, meta: number, refreshedAt: number, now = Date.now()) {
  return shared.revision !== revision || shared.meta !== meta || isStale(refreshedAt, now);
}
// The list is display:none behind a phone's detail view, where it reports (and
// on some browsers keeps) a scroll position of 0.
export function paneHidden(element: { clientHeight: number; offsetParent: Element | null }) {
  return element.offsetParent === null || element.clientHeight === 0;
}
export function scrollToRestore(previous: string | null, selected: string | null, current: number, last: number) {
  return previous !== null && selected === null && current !== last ? last : null;
}
export function dayLabel(timestamp: number, now = new Date()) {
  const value = new Date(timestamp), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  const day = new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  if (day === today.getTime()) return s.today;
  if (day === yesterday.getTime()) return s.yesterday;
  return s.cardDateHeading(value.getFullYear() === now.getFullYear() ? null : value.getFullYear(), value.getMonth() + 1, value.getDate(), value.toLocaleDateString('ja-JP', { weekday: 'short' }));
}
export function cardTags(item: CardItem, tags: Tag[]) {
  const counts = new Map(tags.map(tag => [tag.id, tag.count]));
  return [...item.tags].sort((a, b) => (counts.get(a.id) ?? Infinity) - (counts.get(b.id) ?? Infinity) || a.name.localeCompare(b.name, 'ja')).slice(0, 2);
}
export function ItemCard({ onToggleFavorite, onToggleArchive, actionBusy, item, selected, paused, open, tags = [] }: { onToggleFavorite?: () => void; onToggleArchive?: () => void; actionBusy?: boolean; item: CardItem; selected: boolean; paused: boolean; open: () => void; tags?: Tag[] }) {
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const pending = item.status !== 'done' && !(item.title_summary && ['pending', 'processing'].includes(item.status));
  const badge = item.fetch_status === 'failed' ? s.fetchFailed : item.status === 'failed' ? s.failed
    : pending ? paused ? s.paused : item.status === 'processing' ? s.processing : s.waiting : '';
  const starLabel = item.favorite ? s.removeFavorite : s.addFavorite;
  const archiveLabel = item.archived ? s.unarchive : s.archive;
  return <div class="item-card-wrap"><a data-id={item.id} class={`item-card ${pending ? 'pending' : ''} ${selected ? 'selected' : ''}`} href={`/items/${item.id}`} onClick={event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey && event.button === 0) { event.preventDefault(); open(); } }} aria-current={selected ? 'true' : undefined}>
    <div class="card-content"><div class={`item-title ${item.read ? '' : 'unread'}`}>{!item.read && <span class="unread-dot" aria-hidden="true" />}{item.title_summary || item.source_title || domain(item.canonical_url)}</div>
    {item.hook && <div class="card-hook"><span aria-hidden="true">→ </span>{item.hook}</div>}
    <div class="meta"><span class={`kind ${item.kind}`}>{item.kind === 'x' ? 'X' : 'Web'}</span><span class="source">{item.kind === 'x' ? item.author : domain(item.canonical_url)}</span>{badge && <span class="badge">{badge}</span>}{item.has_unread_addenda && <span class="badge">{s.addendumBadge}</span>}{item.archived && <span class="badge">{s.archivedBadge}</span>}{item.favorite && <span class="favorite-mark" role="img" aria-label={s.favorite}>★</span>}{cardTags(item, tags).map(tag => <span class="tag" key={tag.id}>#{tag.name}</span>)}</div></div>
    {item.thumbnail && failedImage !== item.thumbnail && <img class="card-thumbnail" src={item.thumbnail} loading="lazy" decoding="async" referrerPolicy="no-referrer" alt="" onError={() => setFailedImage(item.thumbnail ?? null)} />}
  </a>
    {(onToggleFavorite || onToggleArchive) && <div class="card-actions">
      {onToggleFavorite && <button class={`icon-button favorite-button ${item.favorite ? 'active' : ''}`} title={starLabel} aria-label={starLabel} aria-pressed={item.favorite} aria-disabled={actionBusy} onClick={() => { if (!actionBusy) onToggleFavorite(); }}><Icon name="star" /></button>}
      {onToggleArchive && <button class="icon-button" title={archiveLabel} aria-label={archiveLabel} aria-pressed={item.archived} aria-disabled={actionBusy} onClick={() => { if (!actionBusy) onToggleArchive(); }}><Icon name={item.archived ? 'unarchive' : 'archive'} /></button>}
    </div>}
  </div>;
}
export function ListEditor({ list, close, changed, listDeleted, itemsDeleted, countsOutdated }: { list: List | null; close: () => void; changed: () => void; listDeleted: (id: string) => void; itemsDeleted: (ids: string[]) => void; countsOutdated: () => void }) {
  const [name, setName] = useState(list?.name ?? ''), [icon, setIcon] = useState(list?.icon ?? '📁'), [description, setDescription] = useState(list?.description ?? '');
  const action = useAction();
  function deleteItems(target: List) {
    if (!confirm(s.confirmListItemsDelete(target.icon, target.name, target.count))) return;
    void action.run(async () => {
      try {
        const result = await api<{ deleted_ids: string[] }>(`/api/lists/${target.id}/delete-items`, 'POST', { expected_count: target.count });
        itemsDeleted(result.deleted_ids); close();
      } catch (error) {
        if (error instanceof ApiError && error.code === 'list_changed') countsOutdated();
        throw error;
      }
    });
  }
  return <Modal title={list ? s.editList : s.newList} close={close}>
    <form onSubmit={event => { event.preventDefault(); void action.run(async () => { await api(`/api/lists${list ? '/' + list.id : ''}`, list ? 'PUT' : 'POST', { name, icon, description }); changed(); close(); }); }}>
      <fieldset disabled={action.busy}><label for="list-name">{s.listName}</label><input id="list-name" autoFocus required maxLength={100} value={name} onInput={e => setName(e.currentTarget.value)} />
        <label for="list-icon">{s.listIcon}</label><input id="list-icon" required maxLength={16} value={icon} onInput={e => setIcon(e.currentTarget.value)} />
        <label for="list-description">{s.listDescription}</label><textarea id="list-description" maxLength={2000} value={description} onInput={e => setDescription(e.currentTarget.value)} />
        <p class="muted">{s.listHint}</p><button class="primary" type="submit">{action.busy ? s.working : s.save}</button>
        {list && <button class="danger" type="button" onClick={() => { if (confirm(s.confirmListDelete)) void action.run(async () => { await api('/api/lists/' + list.id, 'DELETE'); changed(); close(); listDeleted(list.id); }); }}>{s.remove}</button>}
        {list && <button class="danger" type="button" disabled={!list.count} onClick={() => deleteItems(list)}>{s.deleteListItems}</button>}
      </fieldset><ErrorMessage error={action.error} />
    </form>
  </Modal>;
}

export function Browse({ archive, star, busyIds, archiveRevision, archiveEvent, featured, dismiss, setNavigation, order, changeOrder, switching, notice, url, selected, usage, navigate, revision, changed, cache, tags, lists, metadataError, refreshing, refresh, overlay, overlayRevision, removed, itemsRemoved, refreshCounts }: { archive: ArchiveAction; star: (item: CardItem) => void; busyIds: ReadonlySet<string>; archiveRevision: number; archiveEvent?: ArchiveEvent | null; featured?: CardItem | null; dismiss?: () => void; setNavigation?: (value: Navigation | null) => void; order: ItemOrder; changeOrder: (order: ItemOrder, search: string) => void; switching: { search: string } | null; notice: boolean; url: string; selected: string | null; usage: Usage | null; navigate: Navigate; revision: number; changed: () => void; cache: BrowseCache; tags: Tag[]; lists: List[]; metadataError: string; refreshing: boolean; refresh: () => void; overlay: ItemOverlay; overlayRevision: number; removed: Set<string>; itemsRemoved: (ids: string[]) => void; refreshCounts: () => void }) {
  const path = new URL(url, location.origin), isTags = path.pathname === '/tags', isLists = path.pathname === '/lists', isSearch = path.pathname === '/search', isFailed = path.pathname === '/failed', isHome = path.pathname === '/';
  const rawFilter = isHome ? path.searchParams.get('filter') : null;
  const filter = rawFilter === 'unread' || rawFilter === 'favorites' ? rawFilter : null;
  const tagName = path.pathname.startsWith('/tags/') ? decodeURIComponent(path.pathname.slice(6)) : null;
  const listId = path.pathname.startsWith('/lists/') ? path.pathname.slice(7) : null;
  const [tagQuery, setTagQuery] = useState(''), [sort, setSort] = useState<'count' | 'name'>('count');
  const [suggestions, setSuggestions] = useState<TagSuggestion | null>(null), [selectedSuggestions, setSelectedSuggestions] = useState<Set<string>>(new Set());
  const suggestAction = useAction(), applySuggestAction = useAction();
  const [skippedSuggestions, setSkippedSuggestions] = useState(0);
  const [search, setSearch] = useState(switching?.search ?? path.searchParams.get('q') ?? '');
  const cacheKey = browseKey(url, order);
  const orderSelect = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => { if (switching) orderSelect.current?.focus({ preventScroll: true }); }, []);
  const saved = cache.get(cacheKey), [items, setItems] = useState(saved?.items ?? []), [next, setNext] = useState<string | null>(saved?.next_cursor ?? null);
  const [loaded, setLoaded] = useState(!!saved), [editing, setEditing] = useState<List | null | undefined>(undefined), initialRevision = useRef(revision), updatedAt = useRef(saved?.updatedAt ?? 0);
  const pane = useRef<HTMLElement>(null), sentinel = useRef<HTMLDivElement>(null);
  const reader = useRead(), resume = useAction(), loading = reader.busy;
  const hideArchived = isHome && filter !== 'favorites';
  const visible = overlayItems(withoutRemoved(items, removed), overlay).filter(item => !hideArchived || !item.archived);
  const quickActions = (item: CardItem) => ({
    actionBusy: busyIds.has(item.id), onToggleFavorite: () => star(item),
    onToggleArchive: () => archive(item.id, !item.archived, !item.read),
  });
  const latest = useRef({ items, next }); latest.current = { items, next };
  const lastScroll = useRef(saved?.scroll ?? 0), previousSelected = useRef(selected);
  const anchor = useRef<{ ids: string[]; index: number; offset: number } | null>(null);
  const restore = useRef(false), moved = useRef<string | null>(null);
  const slot = useRef<HTMLDivElement>(null), slotHeight = useRef<number | null>(null);
  const openedFeatured = useRef<string | null>(null);
  const suggestion = featured && !removed.has(featured.id) ? overlayItems([featured], overlay)[0] : null;
  function openItem(id: string, daily = false) {
    capture();
    openedFeatured.current = daily ? id : null;
    navigate('/items/' + id, url, selected !== null);
  }
  // A hidden phone pane measures zero. Keep the last visible height until it returns.
  function adjustSlot() {
    const element = pane.current;
    if (!element || !slot.current || paneHidden(element)) return;
    const height = slot.current.getBoundingClientRect().height;
    if (height !== slotHeight.current && !restore.current) {
      // The browser may already have clamped scrollTop to the shorter page.
      const before = element.scrollTop + element.clientHeight >= element.scrollHeight - 1
        ? Math.max(lastScroll.current, element.scrollTop) : element.scrollTop;
      element.scrollTop = adjustedScroll(before, slotHeight.current, height);
      lastScroll.current = element.scrollTop;
    }
    slotHeight.current = height;
  }
  useLayoutEffect(() => {
    if (!slot.current) return;
    const observer = new ResizeObserver(adjustSlot);
    observer.observe(slot.current);
    return () => observer.disconnect();
  }, []);
  function capture() {
    const element = pane.current;
    if (!element || paneHidden(element)) return;
    lastScroll.current = element.scrollTop;
    anchor.current = null;
    if (element.scrollTop <= 0) return;
    const top = element.getBoundingClientRect().top;
    const cards = [...element.querySelectorAll<HTMLElement>('.item-list .item-card')];
    const index = cards.findIndex(card => card.getBoundingClientRect().bottom > top);
    if (index >= 0) anchor.current = { ids: cards.map(card => card.dataset.id!), index, offset: cards[index].getBoundingClientRect().top - top };
  }
  const initialArchiveRevision = useRef(archiveRevision);
  const invalidated = useRef(false), seenOverlayRevision = useRef(overlayRevision);
  if (hideArchived && initialArchiveRevision.current !== archiveRevision) invalidated.current = true;
  useEffect(() => {
    if (overlayNeedsRefetch(seenOverlayRevision.current, overlayRevision, filter !== null)) invalidated.current = true;
    seenOverlayRevision.current = overlayRevision;
  }, [overlayRevision, filter]);
  useLayoutEffect(() => {
    const element = pane.current;
    lastScroll.current = cache.get(cacheKey)?.scroll ?? 0;
    if (element) element.scrollTop = lastScroll.current;
    const record = () => {
      if (element && !paneHidden(element)) lastScroll.current = element.scrollTop;
    };
    element?.addEventListener('scroll', record, { passive: true });
    return () => {
      if (element && !paneHidden(element)) lastScroll.current = element.scrollTop;
      element?.removeEventListener('scroll', record);
      storeBrowse(cache, cacheKey, { items: withoutRemoved(latest.current.items, removed), next: latest.current.next, scroll: lastScroll.current }, updatedAt.current, invalidated.current, overlay);
    };
  }, [url]);
  useLayoutEffect(() => {
    if (notice && isHome && pane.current) {
      pane.current.scrollTop = 0;
      lastScroll.current = 0;
    }
  }, [notice]);
  // Closing the detail shows the list again; put it back where it was.
  useLayoutEffect(() => {
    const element = pane.current, previous = previousSelected.current;
    previousSelected.current = selected;
    if (!element || paneHidden(element)) return;
    const target = scrollToRestore(previous, selected, element.scrollTop, lastScroll.current);
    if (target !== null) element.scrollTop = target;
    adjustSlot();
    const cards = [...element.querySelectorAll<HTMLElement>('.item-list .item-card')];
    if (restore.current) {
      restore.current = false;
      const savedAnchor = anchor.current;
      if (savedAnchor) {
        const id = survivingAnchor(savedAnchor.ids, savedAnchor.index, new Set(cards.map(card => card.dataset.id!)));
        const card = cards.find(card => card.dataset.id === id);
        if (card) element.scrollTop += card.getBoundingClientRect().top - element.getBoundingClientRect().top - savedAnchor.offset;
      } else element.scrollTop = lastScroll.current;
    }
    const focus = previous !== selected && (!selected || selected !== openedFeatured.current) ? selected ?? moved.current : null;
    const card = focus && cards.find(card => card.dataset.id === focus);
    if (card) {
      const bounds = card.getBoundingClientRect(), viewport = element.getBoundingClientRect();
      if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) card.scrollIntoView({ block: 'nearest' });
    }
    if (selected !== openedFeatured.current) openedFeatured.current = null;
    if (!selected) moved.current = null;
    capture();
  }, [selected, items, featured]);
  function suggestTags() {
    if (!confirm(s.confirmTagSuggest)) return;
    setSkippedSuggestions(0);
    void suggestAction.run(async () => {
      const data = await api<TagSuggestion>('/api/tags/suggestions', 'POST', {});
      setSuggestions(data);
      setSelectedSuggestions(new Set([...data.merges.map((_, index) => 'm' + index), ...data.renames.map((_, index) => 'r' + index)]));
    });
  }
  function applyTagSuggestions() {
    if (!suggestions) return;
    void applySuggestAction.run(async () => {
      const merges = suggestions.merges.filter((_, index) => selectedSuggestions.has('m' + index))
        .map(merge => ({ target_name: merge.target.name, source_ids: merge.sources.map(source => source.id) }));
      const renames = suggestions.renames.filter((_, index) => selectedSuggestions.has('r' + index))
        .map(rename => ({ tag_id: rename.from.id, name: rename.to }));
      const result = await api<{ skipped: number }>('/api/tags/apply', 'POST', { merges, renames });
      setSkippedSuggestions(result.skipped);
      setSuggestions(null);
      changed();
    });
  }
  function toggleSuggestion(key: string) {
    setSelectedSuggestions(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }
  const sortOrder = isFailed ? 'newest' : order;
  const inFlight = useRef<symbol | null>(null);
  function load(cursor: string | null) {
    // The observer, detail prefetch and a click can run before busy renders.
    if (cursor && inFlight.current) return;
    const request = inFlight.current = Symbol();
    const snapshot = new Map(overlay);
    const params = itemParams(isFailed, order);
    if (tagName !== null) params.set('tag', tagName); if (listId) params.set('list', listId);
    if (filter) params.set('filter', filter);
    if (isSearch) params.set('q', path.searchParams.get('q') ?? '');
    const fetchPage = (value: string | null) => {
      if (value) params.set('cursor', value);
      return api<Page>('/api/items?' + params);
    };
    return reader.run(current => cursor ? fetchPage(cursor) : refreshPages(visible.at(-1), sortOrder, fetchPage, current), page => {
      if (!page) return;
      if (!cursor) { capture(); restore.current = true; }
      reconcileOverlay(overlay, snapshot, page.items);
      setItems(current => mergePage(current, page.items, cursor, removed));
      setNext(page.next_cursor); setLoaded(true); updatedAt.current = Date.now();
    }).finally(() => { if (inFlight.current === request) inFlight.current = null; });
  }
  useEffect(() => {
    if (!isTags && !isLists && (!isSearch || path.searchParams.get('q')?.trim())
      && (!saved || isStale(saved.updatedAt) || revision !== initialRevision.current)) void load(null);
    else setLoaded(true);
    return reader.cancel;
  }, [revision]);
  const seenArchiveRevision = useRef(archiveRevision);
  useEffect(() => {
    if (seenArchiveRevision.current === archiveRevision) return;
    seenArchiveRevision.current = archiveRevision;
    if (!isHome || (filter && filter !== 'unread')) return;
    if (archiveEvent && archiveNeedsRefetch(archiveEvent, latest.current.items)) void load(null);
  }, [archiveRevision, archiveEvent]);
  const previousOrder = useRef<CardItem[]>([]);
  if (!selected || visible.some(item => item.id === selected)) previousOrder.current = visible;
  const adjacent = selected ? neighbours(visible, selected, previousOrder.current, sortOrder) : null;
  const needsPage = !!adjacent && !adjacent.after && !!next;
  useEffect(() => {
    if (!next || reader.error || !sentinel.current || loading || needsPage) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) void load(next); }, { root: pane.current, rootMargin: '160px' });
    observer.observe(sentinel.current); return () => observer.disconnect();
  }, [next, loading, reader.error, needsPage]);
  const attempted = useRef<string | null>(null);
  useEffect(() => {
    if (!needsPage) { attempted.current = null; return; }
    if (!loading && !reader.error && attempted.current !== selected) {
      attempted.current = selected;
      void load(next);
    }
  }, [selected, needsPage, loading, reader.error]);
  useLayoutEffect(() => {
    if (!selected || !adjacent) { setNavigation?.(null); return; }
    setNavigation?.({ id: selected, hasNext: !!adjacent.after, disabled: !adjacent.after && (!next || loading), move(step) {
      const id = step === 1 ? adjacent.after : adjacent.before;
      if (id && !removed.has(id)) {
        moved.current = id;
        navigate('/items/' + id, history.state?.from ?? null, true);
      } else if (step === 1 && next && !loading) void load(next);
    } });
  }, [selected, adjacent?.after, adjacent?.before, next, loading, items]);
  const list = lists.find(list => list.id === listId), tag = tags.find(tag => tag.name === tagName);
  const title = isTags ? s.tags : isLists ? s.lists : isSearch ? s.search : isFailed ? s.failedItems : tagName !== null ? '# ' + tagName : listId ? (list ? list.icon + ' ' + list.name : s.lists) : s.home;
  const failedItems = usage?.failed_items ?? 0;
  const retryAddendum = useAction();
  function itemsDeleted(ids: string[]) {
    itemsRemoved(ids);
    // The desktop layout can have one of them open beside the list.
    if (hasDetailIn(location.pathname, ids)) navigate(history.state?.from ?? url, null, true);
  }
  function listDeleted(id: string) {
    if (url === '/lists/' + id) navigate('/lists', null, true);
  }
  const picker = <><label class="sr-only" for="item-order">{s.sort}</label>
    <select id="item-order" ref={orderSelect} value={order} onChange={e => changeOrder(e.currentTarget.value === 'oldest' ? 'oldest' : 'newest', search)}>
      <option value="newest">{s.sortNewest}</option><option value="oldest">{s.sortOldest}</option>
    </select></>;
  const filteredTags = tags.filter(tag => tag.name.toLocaleLowerCase().includes(tagQuery.toLocaleLowerCase())).sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name, 'ja') : b.count - a.count || a.name.localeCompare(b.name, 'ja'));
  return <section class="browse page" ref={pane} aria-label={title}>
    {(tagName !== null || listId) && <a class="back-link" href={tagName !== null ? '/tags' : '/lists'} onClick={e => { e.preventDefault(); navigate(tagName !== null ? '/tags' : '/lists'); }}><Icon name="back" />{tagName !== null ? s.tags : s.lists}</a>}
    <div class={`page-heading ${listId && list ? 'with-menu' : ''}`}><h1>{title} {(tag || list) && <small>{s.count((tag ?? list)!.count)}</small>}</h1><button class="text-button" disabled={loading || refreshing} onClick={refresh}>{s.retry}</button>{isTags && <button class="text-button" disabled={suggestAction.busy} onClick={suggestTags}>{suggestAction.busy ? s.working : s.tagSuggest}</button>}{isLists && <button class="text-button" onClick={() => setEditing(null)}><Icon name="add" />{s.newList}</button>}{listId && list && <button class="icon-button" aria-label={`${s.editList}: ${list.name}`} onClick={() => setEditing(list)}><Icon name="more" /></button>}</div>
    {isHome && <div class="item-order"><div class="segments" role="group" aria-label={s.filter}>{([['', s.filterAll], ['unread', s.filterUnread], ['favorites', s.filterFavorites]] as const).map(([value, label]) => <button aria-pressed={filter === (value || null)} onClick={() => navigate(value ? '/?filter=' + value : '/')}>{label}</button>)}</div>{picker}</div>}
    {isHome && notice && <p role="status">{s.oldestSaveNotice}</p>}
    {isFailed && <p class="muted">{s.failedHint}</p>}
    {isSearch && <form class="search-form" onSubmit={event => { event.preventDefault(); navigate('/search?q=' + encodeURIComponent(search)); }}><label class="sr-only" for="keyword">{s.search}</label><div class="search-field"><Icon name="search" /><input id="keyword" autoFocus={!switching} type="search" value={search} maxLength={300} placeholder={s.searchPlaceholder} onInput={e => setSearch(e.currentTarget.value)} /><button type="submit">{s.search}</button></div><p class="muted">{s.searchHint}</p></form>}
    {(isSearch || tagName !== null || listId) && <div class="item-order">{picker}</div>}
    {isHome && (usage?.ai_paused || usage?.daily_limit_reached) && <div class="banner" role="status"><div>{usage.ai_paused ? s.pauseBanner : s.aiDailyReached}{usage.pause_reason && <small>{s.pauseReason}: {s.errors[usage.pause_reason] ?? usage.pause_reason}</small>}</div>{usage.ai_paused && <button class="text-button" disabled={resume.busy} onClick={() => { if (confirm(s.confirmResume)) void resume.run(async () => { await api('/api/settings/ai/resume', 'POST'); changed(); }); }}>{s.aiResume}</button>}</div>}
    {url === '/' && failedItems > 0 && <div class="banner" role="status"><div>{s.failedNotice(failedItems)}</div><button class="text-button" onClick={() => navigate('/failed')}>{s.showFailed}</button></div>}
    <ErrorMessage error={reader.error || metadataError || resume.error || retryAddendum.error} />
    {isTags && <>{skippedSuggestions > 0 && <p role="status">{s.tagSuggestionSkipped(skippedSuggestions)}</p>}<ErrorMessage error={suggestAction.error || applySuggestAction.error} /><label class="sr-only" for="tag-search">{s.tagSearch}</label><input id="tag-search" type="search" placeholder={s.tagSearch} value={tagQuery} onInput={e => setTagQuery(e.currentTarget.value)} /><div class="segments" role="group" aria-label={s.sort}>{(['count', 'name'] as const).map(value => <button aria-pressed={sort === value} onClick={() => setSort(value)}>{value === 'count' ? s.byCount : s.byName}</button>)}</div><div class="rows">{filteredTags.map(tag => <a class="collection-row" href={'/tags/' + encodeURIComponent(tag.name)} onClick={e => { e.preventDefault(); navigate('/tags/' + encodeURIComponent(tag.name)); }}><span>{tag.name}</span><span class="muted">{tag.count} ›</span></a>)}</div>{loaded && !filteredTags.length && <p class="empty">{s.noResults}</p>}{suggestions && !suggestions.merges.length && !suggestions.renames.length && <p class="muted" role="status">{s.noTagSuggestions}</p>}</>}
    {isLists && <><div class="rows">{lists.map(list => <div class="list-row" key={list.id}><a class="collection-row" href={'/lists/' + list.id} onClick={e => { e.preventDefault(); navigate('/lists/' + list.id); }} onContextMenu={e => { e.preventDefault(); setEditing(list); }}><div><span>{list.icon} {list.name}</span><small class="list-description">{list.description}</small></div><span class="muted">{list.count} ›</span></a><button class="icon-button" aria-label={`${s.editList}: ${list.name}`} onClick={() => setEditing(list)}><Icon name="more" /></button></div>)}</div><p class="muted">{s.listHint}</p></>}
    {url === '/' && <div ref={slot} class="resurface-slot">{suggestion && !suggestion.archived && <section class="resurface">
      <div><h2>{s.resurface}</h2><button class="icon-button" aria-label={s.dismissResurface} onClick={dismiss}><Icon name="close" /></button></div>
      <ItemCard {...quickActions(suggestion)} item={suggestion} tags={tags} selected={selected === suggestion.id} paused={!!usage?.ai_paused} open={() => openItem(suggestion.id, true)} />
    </section>}</div>}
    {!isLists && !isTags && <><div class="item-list">{visible.map((item, index, all) => <div key={item.id}>{(index === 0 || new Date(item.created_at).toDateString() !== new Date(all[index - 1].created_at).toDateString()) && <h2 class="date-heading">{dayLabel(item.created_at)}</h2>}<ItemCard {...quickActions(item)} item={item} tags={tags} selected={selected === item.id} paused={!!usage?.ai_paused} open={() => openItem(item.id)} />{isFailed && item.error === 'addendum_failed' && <div class="addendum-failure"><p>{s.errors.addendum_failed}</p><button disabled={retryAddendum.busy} onClick={() => { if (confirm(s.confirmResummarize)) void retryAddendum.run(async () => { await api('/api/items/' + item.id + '/resummarize', 'POST'); changed(); }); }}>{s.resummarize}</button></div>}</div>)}</div>
      {(loading || !loaded) && !reader.error && <p class="empty" role="status">{s.loading}</p>}
      {loaded && !visible.length && !next && !reader.error && <div class="empty"><Icon name={isSearch ? 'search' : 'home'} /><p>{isFailed ? s.noFailedItems : isSearch ? search.trim() ? s.noResults : s.searchStart : filter === 'unread' ? s.noUnread : filter === 'favorites' ? s.noFavorites : s.empty}</p>{!isSearch && !isFailed && !filter && <p class="muted">{s.emptyHint}</p>}</div>}
      {next && <div ref={sentinel} class="load-more"><button disabled={loading} onClick={() => void load(next)}>{loading ? s.loading : s.loadMore}</button></div>}
      {loaded && visible.length > 0 && !next && <p class="list-end">{s.end}</p>}
    </>}
    {editing !== undefined && <ListEditor list={editing && (lists.find(list => list.id === editing.id) ?? editing)} close={() => setEditing(undefined)} changed={changed} listDeleted={listDeleted} itemsDeleted={itemsDeleted} countsOutdated={refreshCounts} />}
    {suggestions && (suggestions.merges.length > 0 || suggestions.renames.length > 0) && <Modal title={s.tagSuggestionTitle} close={() => setSuggestions(null)}>
      <form onSubmit={event => { event.preventDefault(); applyTagSuggestions(); }}>
        <p class="muted">{s.tagSuggestionHint}</p>
        <ul class="plain-list">
          {suggestions.merges.map((merge, index) => <li key={'m' + index}><label class="check-row"><input type="checkbox" checked={selectedSuggestions.has('m' + index)} onChange={() => toggleSuggestion('m' + index)} />
            <span>{merge.sources.map(source => `${source.name} (${s.tagSuggestionCount(source.count)})`).join(', ')} → {merge.target.name}{merge.target.id ? ` (${s.tagSuggestionCount(merge.target.count)})` : ''}</span></label></li>)}
          {suggestions.renames.map((rename, index) => <li key={'r' + index}><label class="check-row"><input type="checkbox" checked={selectedSuggestions.has('r' + index)} onChange={() => toggleSuggestion('r' + index)} />
            <span>{rename.from.name} ({s.tagSuggestionCount(rename.from.count)}) → {rename.to}</span></label></li>)}
        </ul>
        <button class="primary" type="submit" disabled={applySuggestAction.busy || !selectedSuggestions.size}>{applySuggestAction.busy ? s.working : s.applyTagSuggestions}</button>
        <ErrorMessage error={applySuggestAction.error} />
      </form>
    </Modal>}
  </section>;
}
