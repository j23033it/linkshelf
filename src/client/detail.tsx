import { useLayoutEffect, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, date, domain, errorMessage, safeUrl, useAction, type CardItem, type Tag, type Item, type List } from './api';
import { ErrorMessage, Icon, Modal } from './ui';
import { strings as s } from './strings';
import type { Navigate } from './router';
import { ItemCard, overlayItems, withoutRemoved, type ArchiveAction, type ItemOverlay, type ItemPatch } from './browse';
import { autoReadOnce, changeClock, type AutoRead } from './reads';
import { Images } from './images';
import type { Navigation } from './reading';

export function itemErrorMessage(code: string | null | undefined, phase: 'fetch' | 'ai') {
  if (!code) return '';
  const messages = phase === 'fetch' ? s.fetchErrors : s.errors;
  return Object.hasOwn(messages, code) ? messages[code] : phase === 'fetch' ? s.fetchErrorFallback : s.aiErrorFallback;
}

type ReadTimestamps = { archived_at?: number | null; id: string; read_at: number | null; favorited_at: number | null };
// A GET that started before a local read/favorite change must not bring back the
// old timestamps; the other fields in its response are still fresh.
export function mergeItemResponse<T extends ReadTimestamps>(response: T, local: ReadTimestamps | null, startedAt: number, changedAt: number): T {
  return changedAt === startedAt || local?.id !== response.id ? response : { ...response, ...(local.archived_at !== undefined && { archived_at: local.archived_at }), read_at: local.read_at, favorited_at: local.favorited_at };
}

export function mergedIntoId(error: unknown) {
  return error instanceof ApiError && error.mergedInto ? error.mergedInto : null;
}

function Classification({ item, close, changed, lists }: { item: Item; lists: List[]; close: () => void; changed: () => void }) {
  const [tags, setTags] = useState(item.tags.map(tag => tag.name).join('\n')), [selected, setSelected] = useState(item.lists.map(list => list.id));
  const action = useAction(), tagField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const frame = requestAnimationFrame(() => tagField.current?.focus()); return () => cancelAnimationFrame(frame); }, [lists]);
  return <Modal title={s.editClassification} close={close}><form onSubmit={event => { event.preventDefault(); void action.run(async () => {
    const names = tags.split('\n').map(tag => tag.trim().replace(/^#/u, '').trim()).filter(Boolean);
    await api('/api/items/' + item.id + '/classification', 'PUT', { tags: names, list_ids: selected }); changed(); close();
  }); }}><fieldset disabled={action.busy}>
    <label for="manual-tags">{s.tags}</label><textarea ref={tagField} id="manual-tags" value={tags} onInput={e => setTags(e.currentTarget.value)} /><p class="muted">{s.tagsHint}</p>
    <legend>{s.lists}</legend>{lists?.map(list => <label class="check-row" key={list.id}><input type="checkbox" checked={selected.includes(list.id)} onChange={e => setSelected(e.currentTarget.checked ? [...selected, list.id] : selected.filter(id => id !== list.id))} />{list.icon} {list.name}</label>)}
    <p class="muted">{s.manualHint}</p><button class="primary" type="submit">{action.busy ? s.working : s.save}</button>
  </fieldset><ErrorMessage error={action.error} /></form></Modal>;
}

export function Detail({ archive, actionBusy, update, from, overlay = new Map(), deleted = new Set(), tags, paused = false, navigation, id, back, navigate, changed, removed, revision, lists, patched }: { archive?: ArchiveAction; actionBusy?: boolean; update?: (Partial<ReadTimestamps> & { id: string }) | null; from?: string | null; overlay?: ItemOverlay; deleted?: Set<string>; tags?: Tag[]; paused?: boolean; navigation?: Navigation | null; id: string; back: () => void; navigate: Navigate; changed: () => void; removed: (ids: string[]) => void; revision: number; lists: List[]; patched: (patch: ItemPatch) => void }) {
  const [item, setItem] = useState<Item | null>(null), [editing, setEditing] = useState(false), [notice, setNotice] = useState('');
  const [related, setRelated] = useState<CardItem[]>([]);
  useEffect(() => {
    let current = true;
    void api<{ items: CardItem[] }>('/api/items/' + id + '/related').then(data => {
      if (current && Array.isArray(data.items)) setRelated(data.items);
    }).catch(() => { /* Optional section. */ });
    return () => { current = false; };
  }, [id]);
  const recommendations = overlayItems(withoutRemoved(related, deleted), overlay);
  const [loading, setLoading] = useState(true), [loadError, setLoadError] = useState(''), [attempt, setAttempt] = useState(0);
  const action = useAction(), pane = useRef<HTMLElement>(null), scroll = useRef<HTMLDivElement>(null), menu = useRef<HTMLDetailsElement>(null);
  const openedAddenda = useRef<{ id: string; ids: Set<string> } | null>(null);
  const autoRead = useRef<AutoRead | null>(null), latest = useRef<Item | null>(null), mutations = useRef(changeClock()).current;
  autoRead.current ??= autoReadOnce((itemId, watermark) => api('/api/items/' + itemId + '/read', 'POST', { watermark }));
  latest.current = item;
  const previousUpdate = useRef(update);
  const pendingUpdate = useRef<typeof update>(null);
  useLayoutEffect(() => {
    if (previousUpdate.current === update) return;
    previousUpdate.current = update;
    if (update?.id !== id) return;
    if (!latest.current) {
      pendingUpdate.current = { ...pendingUpdate.current, ...update };
      return;
    }
    mutations.commit();
    latest.current = { ...latest.current, ...update };
    setItem(latest.current);
  }, [update]);
  useEffect(() => {
    let cancelled = false; setLoading(true); setLoadError('');
    const startedAt = mutations.value;
    void api<Item>('/api/items/' + id).then(result => { if (cancelled) return;
      const merged = { ...mergeItemResponse(result, latest.current, startedAt, mutations.value), ...pendingUpdate.current };
      pendingUpdate.current = null;
      if (openedAddenda.current?.id !== merged.id) openedAddenda.current = { id: merged.id, ids: new Set(merged.addenda.filter(a => a.unread).map(a => a.id)) };
      latest.current = merged; setItem(merged); setLoading(false);
      patched({ id: merged.id, values: { read: merged.read_at !== null, favorite: merged.favorited_at !== null } });
      if (autoRead.current!.firstLoad(merged.id, merged.addenda.some(a => a.unread) ? null : merged.read_at, merged.addenda_watermark)) {
        mutations.commit();
        setItem(current => { const next = current?.id === merged.id ? { ...current, read_at: Date.now() } : current; latest.current = next; return next; });
        patched({ id: merged.id, values: { read: true, has_unread_addenda: false }, pending: true });
        void autoRead.current!.wait().then(() => patched({ id: merged.id, values: {}, pending: false }));
      }
    })
      .catch(error => {
        if (cancelled) return;
        const merged = mergedIntoId(error);
        if (merged && merged !== id) { navigate('/items/' + merged, null, true); return; }
        setLoadError(errorMessage(error)); setLoading(false);
      });
    return () => { cancelled = true; };
  }, [id, revision, attempt]);
  useEffect(() => { setItem(null); setEditing(false); setNotice(''); scroll.current?.scrollTo({ top: 0 }); pane.current?.focus({ preventScroll: true }); }, [id]);
  useEffect(() => {
    // The native details element has no outside-click or Escape handling.
    const outside = (event: Event) => { if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.removeAttribute('open'); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && menu.current?.open) { menu.current.removeAttribute('open'); menu.current.querySelector('summary')?.focus(); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, []);
  useLayoutEffect(() => {
    function keydown(event: KeyboardEvent) {
      const target = event.target;
      if (event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        menu.current?.open || document.querySelector('dialog[open]') ||
        (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select')))) return;
      const key = event.key.toLowerCase();
      if (key === 'e') toggleArchive();
      if (key === 'j' || key === 'k') navigation?.move(key === 'j' ? 1 : -1);
    }
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  });
  const closeMenu = () => menu.current?.removeAttribute('open');
  // Use the x.com universal link (F-33). iPhone hardware in standalone PWA
  // mode is unverified; confirm app opening before publication.
  const iPhone = /iPhone|iPod/u.test(navigator.userAgent);
  const xApp = item?.kind === 'x' && iPhone;
  const link = item ? safeUrl(xApp ? item.canonical_url : item.url) ?? safeUrl(item.canonical_url) : undefined;
  const fetchNote = itemErrorMessage(item?.fetch_error, 'fetch');
  const aiNote = itemErrorMessage(item?.error, 'ai');
  const archived = item?.archived_at != null;
  function toggleArchive() {
    if (!item || action.busy || actionBusy) return;
    archive?.(id, !archived, item.read_at === null, () => {
      if (archived || !pane.current || (from && from !== '/' && !from.startsWith('/?filter=unread'))) return;
      if (window.matchMedia('(min-width: 1024px)').matches && navigation?.hasNext) navigation.move(1);
      else back();
    });
  }
  const favorite = item?.favorited_at != null;
  const toggleFavorite = () => { if (item) void action.run(async () => {
    mutations.begin();
    const result = await api<{ favorited_at: number | null }>('/api/items/' + id + '/favorite', 'PUT', { favorite: !favorite });
    mutations.commit();
    setItem(current => { const next = current?.id === id ? { ...current, favorited_at: result.favorited_at } : current; latest.current = next; return next; });
    patched({ id, values: { favorite: result.favorited_at !== null } });
  }); };
  return <article class="detail-pane" ref={pane} tabIndex={-1} aria-label={s.detail}>
    <div class="detail-scroll" ref={scroll}>
      <div class="detail-toolbar"><button class="icon-button detail-back" aria-label={s.back} onClick={back}><Icon name="back" /></button>
        {item && <div class="detail-actions">
          <button class={`icon-button favorite-button ${favorite ? 'active' : ''}`} aria-label={favorite ? s.removeFavorite : s.addFavorite} aria-pressed={favorite} disabled={action.busy} onClick={toggleFavorite}><Icon name="star" /></button>
          <button class="icon-button archive-button" aria-label={archived ? s.unarchive : s.archive} title={archived ? s.unarchive : s.archive} aria-pressed={archived} aria-disabled={action.busy || actionBusy} onClick={toggleArchive}><Icon name={archived ? 'unarchive' : 'archive'} /></button>
          <details class="item-menu" ref={menu}><summary aria-label={s.more}><Icon name="more" /></summary><div class="menu">
            <button disabled={action.busy || item.status === 'processing' || item.status === 'pending' || item.fetch_status !== 'done'} onClick={() => { closeMenu(); if (confirm(s.confirmResummarize)) void action.run(async () => { await api('/api/items/' + id + '/resummarize', 'POST'); setNotice(s.resummarizeAccepted); changed(); }); }}>{s.resummarize}</button>
            <button disabled={action.busy} onClick={() => { closeMenu(); setEditing(true); }}>{s.editClassification}</button>
            <button disabled={action.busy || item.read_at === null} onClick={() => { closeMenu(); void action.run(async () => {
              mutations.begin();
              await autoRead.current!.wait();
              await api('/api/items/' + id + '/read', 'DELETE');
              mutations.commit();
              setItem(current => { const next = current?.id === id ? { ...current, read_at: null } : current; latest.current = next; return next; });
              patched({ id, values: { read: false } });
            }); }}>{s.markUnread}</button>
            <button class="danger" disabled={action.busy} onClick={() => { closeMenu(); if (confirm(s.confirmItemDelete)) void action.run(async () => { await api('/api/items/' + id, 'DELETE'); removed([id]); back(); }); }}>{s.remove}</button>
          </div></details>
        </div>}
      </div>
      <div class="detail-content">
        <ErrorMessage error={action.error} /><ErrorMessage error={loadError} />{loadError && <button disabled={loading} onClick={() => setAttempt(value => value + 1)}>{s.retry}</button>}
        {loading && !item && <p role="status">{s.loading}</p>}
        {notice && <p class="message" role="status">{notice}</p>}
        {item && <><div class="meta detail-meta"><span class={`kind ${item.kind}`}>{item.kind === 'x' ? 'X' : 'Web'}</span><span>{item.author || domain(item.canonical_url)}</span>{item.published_at && <span>{s.published} {date(item.published_at)}</span>}<span>{s.stored} {date(item.created_at, true)}</span></div>
          <h1>{item.title_summary || item.source_title || domain(item.canonical_url)}</h1>
          <div class="chips">{item.tags.map(tag => <a class="chip" key={tag.id} href={'/tags/' + encodeURIComponent(tag.name)} onClick={e => { e.preventDefault(); navigate('/tags/' + encodeURIComponent(tag.name)); }}>#{tag.name}</a>)}{item.lists.map(list => <a class="chip list-chip" key={list.id} href={'/lists/' + list.id} onClick={e => { e.preventDefault(); navigate('/lists/' + list.id); }}>{list.icon} {list.name}</a>)}</div>
          {item.url && <p class="source-url"><span class="source-label">{s.originalUrl}</span>{xApp ? item.url : <a href={safeUrl(item.url) ?? undefined} target="_blank" rel="noopener noreferrer">{item.url}</a>}</p>}
          {item.thread_partial && <p class="note">{s.partialThread}</p>}
          {item.fetch_status === 'failed' ? <p class="note">{fetchNote || s.fetchFailed}</p>
            : item.fetch_status !== 'done' ? <p class="note">{s.fetching}</p>
            : fetchNote && <p class="note">{fetchNote}</p>}
          {item.status === 'failed' && <p class="note">{s.failed}{aiNote && <small>{aiNote}</small>}</p>}
          {item.status === 'processing' && <p class="note" role="status">{s.processing}</p>}
          {item.detail_summary ? <><h2>{s.points}</h2><ul class="points">{item.detail_summary.points.map((point, index) => <li key={index}>{point}</li>)}</ul><h2>{s.summary}</h2><p class="summary-text">{item.detail_summary.summary}</p></>
            : !item.detail_summary && item.status !== 'processing' && item.fetch_status === 'done' && <><p class="muted summary-empty">{s.summaryPending}</p><p class="muted">{s.pendingHint}</p></>}
          {item.addenda.length > 0 && <section><h2>{s.addendaTitle}</h2>{item.addenda.map(entry => <div class="quote" key={entry.id}><strong>{s.addendumSource(entry.author || domain(entry.source_url))} {openedAddenda.current?.ids.has(entry.id) && <span class="badge">{s.addendumNew}</span>}</strong><p>{entry.text}</p><a href={safeUrl(entry.source_url) ?? undefined} target="_blank" rel="noopener noreferrer">{s.quoteLink} ↗</a> <time class="muted" dateTime={new Date(entry.created_at).toISOString()}>{date(entry.created_at, true)}</time></div>)}</section>}
          <Images key={item.id} urls={item.image_urls} />
          {item.quoted_content.length > 0 && <><h2>{s.quotes}</h2>{item.quoted_content.map(quote => {
            const translation = item.detail_summary?.quote_translations?.find(entry => entry.id === quote.post_id);
            return <blockquote class="quote" key={quote.post_id}>
              <strong>{quote.author.name} (@{quote.author.screen_name})</strong>
              <p>{translation?.text ?? quote.text}</p>
              {translation && <>
                <small class="muted">{s.quoteTranslated}</small>
                <details><summary>{s.quoteOriginal}</summary><p>{quote.text}</p></details>
              </>}
              <a href={safeUrl(quote.url) ?? undefined} target="_blank" rel="noopener noreferrer">{s.quoteLink} ↗</a>
            </blockquote>;
          })}</>}
          {item.linked_content?.length > 0 && <><h2>{s.linkedPages}</h2>{item.linked_content.map(page => <div class="quote" key={page.url}><strong>{page.title || page.url}</strong>{page.site && <p>{page.site}</p>}<a href={safeUrl(page.url) ?? undefined} target="_blank" rel="noopener noreferrer">{page.url} ↗</a></div>)}</>}
          {item.source_title && item.title_summary && <div class="source-title"><h2>{s.sourceTitle}</h2><p>{item.source_title}</p></div>}
          {item.content_text && <details class="original-text"><summary>{s.originalText}</summary><p>{item.content_text}</p></details>}
          {recommendations.length > 0 && <section class="related"><h2>{s.related}</h2>
            {recommendations.map(card => <ItemCard key={card.id} item={card} tags={tags} paused={paused} selected={false} open={() => navigate('/items/' + card.id, from ?? '/')} />)}
          </section>}
        </>}
      </div>
    </div>
    {(navigation || (item && link)) && <div class="detail-bottom"><div class="detail-buttons">{item && link && <a class={`open-button ${xApp ? 'x-button' : 'primary'}`} href={link} target="_blank" rel="noopener noreferrer">{xApp ? s.openX : s.openBrowser}<Icon name="arrow" /></a>}
      {navigation && <button class="next-item" disabled={navigation.disabled} onClick={() => navigation.move(1)}>{s.next}</button>}
    </div></div>}
    {editing && item && <Classification item={item} lists={lists} close={() => setEditing(false)} changed={changed} />}
  </article>;
}

export function SaveSheet({ close, saved, open }: { close: () => void; saved: () => void; open: (id: string) => void }) {
  const [url, setUrl] = useState(''), [duplicate, setDuplicate] = useState<string | null>(null), action = useAction();
  return <Modal title={s.saveUrl} close={close}><form onSubmit={event => { event.preventDefault(); void action.run(async () => {
    const result = await api<{ id: string; duplicate: boolean }>('/api/items', 'POST', { url });
    if (result.duplicate) setDuplicate(result.id); else saved();
  }); }}><fieldset disabled={action.busy}><label for="save-url">{s.url}</label><input autoFocus id="save-url" type="url" inputMode="url" autoCapitalize="off" spellcheck={false} required maxLength={8192} placeholder={s.urlPlaceholder} value={url} onInput={e => { setUrl(e.currentTarget.value); setDuplicate(null); }} /><button class="primary" type="submit">{action.busy ? s.working : s.save}</button></fieldset><ErrorMessage error={action.error} />
    {duplicate && <div class="message" role="status"><p>{s.duplicate}</p><button type="button" onClick={() => open(duplicate)}>{s.openExisting}</button></div>}
    <p class="muted">{s.saveHint}</p></form></Modal>;
}
