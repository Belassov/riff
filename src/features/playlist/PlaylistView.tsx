/**
 * Main → Плейлист (DESIGN_BRIEF §3.3): header (kind label, H1, meta, Слушать / Перемешать / К играющему /
 * filter), playlist chips strip under 760px, virtualized track table.
 * The pane is keyed by playlist id: switching playlists remounts it (restores that playlist's
 * scroll, cursor and column sort from settings; the filter text lives in useUi().filter for the session).
 *
 * Filter modes (the marker icon in the filter field, settings.filterHighlight):
 *   - filter (default): only matching rows are shown;
 *   - «подсветка»: every row stays, matches are marked and the cursor jumps to the first one while typing.
 * F3 / Shift+F3 walk the matches in both modes (work from the field and from the table; with an empty field
 * F3 focuses it). The filter text is kept.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '@/api';
import type { Playlist, TrackId } from '@/api/types';
import { addToPlaylist, createPlaylist, goToPlaying, openPlaylist, playPlaylist, playTracks, startIndex, togglePlay } from '@/actions';
import { runCommand } from '@/commands/registry';
import { Icon } from '@/components/Icon';
import { Bars } from './rows';
import { importPlaylists } from '@/features/sidebar/playlistActions';
import { parseSmartRule, serializeSmartRule } from '@/features/smart/evaluate';
import { createSmartFromTemplate } from '@/features/smart/quick';
import { useLayout } from '@/hooks/useLayout';
import { t, useT } from '@/i18n';
import { useDropTarget } from '@/lib/dnd';
import { computeOrder, filterOrder, nextSort, NO_SORT, type SortKey, type SortState } from '@/lib/search';
import { useRowHeight } from '@/lib/theme';
import { formatTotal, tracksGen } from '@/lib/format';
import { flipFrom, glide, motionOn } from '@/lib/motion';
import { getTrack, useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { autoKindLabel, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { listMeta, metaLine, usePlaylistIds } from './data';
import { finder, getActiveList, sorter } from './trackList';
import { TrackTable, type TableCols } from './TrackTable';
import { useColumnFit } from './columnFit';
import { HIDE_ALBUM, HIDE_GENRE, HIDE_YEAR } from './filterWhy';
import { SelSummary, useSelSummary } from './selSummary';
import { LibraryEmpty, useLibraryIsEmpty } from '@/features/library/LibraryEmpty';
import './playlist.css';

export function PlaylistView() {
  const id = useUi((s) => s.activePlaylistId);
  const p = usePlaylists((s) => s.list.find((x) => x.id === id) ?? s.list[0]);
  // The active playlist vanished (deleted elsewhere / stale id) → make the fallback the active one (sidebar highlight).
  useEffect(() => { if (p && p.id !== id) useUi.setState({ activePlaylistId: p.id }); }, [p, id]);
  // First run / empty library: just the onboarding — no disabled «Слушать», filter or column headers around it.
  const empty = useLibraryIsEmpty();
  if (empty) return <div className="pl-view"><LibraryEmpty /></div>;
  if (!p) return <div className="pl-view" />;
  return <PlaylistPane key={p.id} p={p} />;
}

/** Debounced copy of `value`; the setter applies a value immediately (Enter / clear must not wait). */
function useDebounced<T>(value: T, ms: number): [T, (v: T) => void] {
  const [v, setV] = useState(value);
  useEffect(() => { if (Object.is(v, value)) return; const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms, v]);
  return [v, setV];
}

/**
 * The header folds into its one-line form while the list is scrolled (TrackTable `onCompact`). Header and list are
 * moved with FLIP / `translate` (compositor only, motion off → instant); the layout is read once per fold, never in
 * a scroll handler.
 */
function useFoldingHeader(rootRef: React.RefObject<HTMLElement | null>, headRef: React.RefObject<HTMLElement | null>) {
  return useCallback((on: boolean, initial: boolean) => {
    const head = headRef.current, root = rootRef.current; if (!head || !root) return;
    if (on === head.hasAttribute('data-compact')) return;
    const sc = root.querySelector<HTMLElement>('.tt-scroll');
    // A list only a little taller than its box would lose its scroll range by folding and unfold at once: keep it.
    if (on && sc && sc.scrollHeight - sc.clientHeight < head.offsetHeight + 64) return;
    const animate = !initial && motionOn();
    const title = head.querySelector<HTMLElement>('.pl-h1'), acts = head.querySelector<HTMLElement>('.pl-actions');
    const h0 = animate ? head.offsetHeight : 0;
    const r1 = animate ? title?.getBoundingClientRect() ?? null : null, r2 = animate ? acts?.getBoundingClientRect() ?? null : null;
    head.toggleAttribute('data-compact', on);
    if (!animate) return;
    const dy = h0 - head.offsetHeight;
    flipFrom(title, r1, { scale: false });
    flipFrom(acts, r2, { scale: false });
    title?.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.22,1,.36,1)' });
    // the list (and the chips strip) slide into the room the header gave up / took back
    if (dy) for (const el of root.querySelectorAll<HTMLElement>(':scope > .pl-chips, :scope > .tt-frame')) glide(el, 0, dy);
  }, [rootRef, headRef]);
}

const openLibrary = () => { useSettings.getState().set({ view: 'library' }); useUi.setState({ library: { artist: null, albumId: null } }); };

/** Focus the track table; select the first visible row when nothing is selected yet. */
function focusTable() {
  const L = getActiveList(); if (!L) return;
  L.el()?.focus();
  if (L.cursorIndex() < 0 && L.hasRows()) L.selectIndex(0);
}

function PlaylistPane({ p }: { p: Playlist }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const ids = usePlaylistIds(p);
  const version = useLibrary((s) => s.version);
  const [text, setText] = useState(() => useUi.getState().filter[p.id] ?? '');
  const [query, setQuery] = useDebounced(text, 80);
  // Column sort is remembered per playlist (reading directly from settings keeps external actions like Commit sort in sync).
  const sort: SortState = useSettings((s) => s.sorts[p.id] ?? NO_SORT);
  const setSort = useCallback((next: SortState) => {
    const s = useSettings.getState(); const sorts = { ...s.sorts };
    if (next.key) sorts[p.id] = next.then ? { key: next.key, dir: next.dir, then: next.then } : { key: next.key, dir: next.dir };
    else delete sorts[p.id];
    s.set({ sorts });
  }, [p.id]);
  useEffect(() => {
    if ((useUi.getState().filter[p.id] ?? '') !== query) useUi.setState((s) => ({ filter: { ...s.filter, [p.id]: query } }));
  }, [p.id, query]);

  // `version`: tracks may change under the same ids (tags rescanned) → re-filter / re-sort.
  const highlight = useSettings((s) => s.filterHighlight);
  const order = useMemo(() => computeOrder(ids, highlight ? '' : query, sort, getTrack), [ids, query, sort, version, highlight]);
  /** «Подсветка»: base indices matching the query (nothing is hidden). */
  const hits = useMemo(() => (highlight && query.trim() ? new Set(filterOrder(ids, query, getTrack)) : null), [highlight, ids, query, version]);

  // F3 / Shift+F3: next / previous match from the cursor (wraps). Filter mode: every visible row is a match.
  const find = useCallback((dir: 1 | -1) => {
    if (!query.trim()) { const el = document.querySelector<HTMLInputElement>('input[data-pl-filter]'); el?.focus(); el?.select(); return; }
    const L = getActiveList(), n = order.length; if (!L || !n) return;
    let i = L.cursorIndex(); if (i < 0) i = dir > 0 ? -1 : 0;
    for (let step = 0; step < n; step++) {
      i = (i + dir + n) % n;
      if (!hits || hits.has(order[i])) { L.reveal(i); return; }
    }
  }, [query, order, hits]);
  useEffect(() => { finder.current = find; return () => { if (finder.current === find) finder.current = null; }; }, [find]);
  // «Подсветка»: typing moves the cursor to the first match at / after it (find-as-you-type).
  const lastHitQuery = useRef('');
  useEffect(() => {
    if (!hits) { lastHitQuery.current = ''; return; }
    if (lastHitQuery.current === query) return;
    lastHitQuery.current = query;
    const L = getActiveList(); if (!L || !hits.size) return;
    const c = L.cursorIndex();
    if (c >= 0 && hits.has(order[c])) L.reveal(c); else find(1);
  }, [hits, query, order, find]);
  const wf = useColumnFit();
  const colSettings = useSettings((s) => s.columns);
  const rowH = useRowHeight();
  const cols: TableCols = useMemo(() => ({
    no: colSettings.no,
    loved: colSettings.loved,
    album: colSettings.album && wf.album,
    year: colSettings.year && wf.year,
    format: colSettings.format,
    plays: colSettings.plays,
    added: colSettings.added,
  }), [colSettings, wf]);

  const sortRef = useRef(sort); sortRef.current = sort;
  const onSort = useCallback((k: SortKey, shift = false) => setSort(nextSort(sortRef.current, k, shift)), [setSort]);
  // the same cycle for the palette commands «Сортировка плейлиста: …» (features/playlist/commands.ts)
  useEffect(() => {
    const fn = (k: SortKey | null) => { const next = k ? nextSort(sortRef.current, k) : NO_SORT; setSort(next); return next; };
    sorter.current = fn;
    return () => { if (sorter.current === fn) sorter.current = null; };
  }, [setSort]);
  const clearFilter = useCallback(() => { setText(''); setQuery(''); }, [setQuery]);
  /** Apply the typed filter now (no debounce) and move the keyboard to the table. */
  const commitFilter = useCallback(() => { flushSync(() => setQuery(text)); focusTable(); }, [setQuery, text]);
  const visibleIds = (): TrackId[] => order.map((k) => ids[k]);
  const summary = useMemo(() => new SelSummary(), []);
  const headRef = useRef<HTMLDivElement>(null);
  const onCompact = useFoldingHeader(rootRef, headRef);
  // filter hits through columns that are not on screen explain themselves (rows.tsx `Why`)
  const hiddenCols = (cols.album ? 0 : HIDE_ALBUM) | (cols.year ? 0 : HIDE_YEAR) | HIDE_GENRE;

  return (
    <div className="pl-view pl-fold" ref={rootRef}>
      <PlaylistHeader p={p} ids={ids} shown={query ? (hits ? hits.size : order.length) : -1} highlight={highlight} summary={summary} headRef={headRef}
        sort={sort} onSort={onSort} onResetSort={() => setSort(NO_SORT)}
        onPlay={() => { const v = visibleIds(); void playTracks(v, startIndex(v.length), p.id, p.name); }}
        onShuffle={() => {
          const v = visibleIds(); if (!v.length) return;
          // «Перемешать» turns the global shuffle mode on — say so, with a way back (it stays on for the next album too).
          if (!usePlayer.getState().shuffle) toast(t('playlist.header.shuffleOnToast'), { label: t('playlist.header.shuffleOff'), run: () => void api.setShuffle(false) });
          void api.setShuffle(true).then(() => playTracks(v, startIndex(v.length, true), p.id, p.name));
        }}
        filter={text} setFilter={setText} onClear={clearFilter} onCommit={commitFilter} />
      <ChipsGate activeId={p.id} />
      <TrackTable playlistId={p.id} playlistName={p.name} normal={p.kind === 'normal'} ids={ids} order={order}
        sort={sort} onSort={onSort} cols={cols} rowH={rowH} query={highlight ? '' : query} hits={hits} onClearFilter={clearFilter} onOpenLibrary={openLibrary}
        matchQuery={query} hiddenCols={hiddenCols} summary={summary} onCompact={onCompact} />
    </div>
  );
}

interface HeaderProps {
  p: Playlist; ids: TrackId[];
  /** Rows passing the filter, -1 = no filter. */
  shown: number;
  onPlay: () => void; onShuffle: () => void;
  filter: string; setFilter: (s: string) => void;
  onClear: () => void; onCommit: () => void;
  /** «Подсветка» mode is on (matches are marked instead of filtering). */
  highlight: boolean;
  summary: SelSummary;
  headRef: React.RefObject<HTMLDivElement | null>;
  sort: SortState;
  onSort: (k: SortKey) => void;
  onResetSort: () => void;
}

/** Meta line: the selection while several rows are selected, else the filter count, else the playlist's own meta. */
function HeaderMeta({ ids, shown, summary }: { ids: TrackId[]; shown: number; summary: SelSummary }) {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const meta = useMemo(() => metaLine(listMeta(ids)), [ids, version, t]);
  const [count, seconds] = useSelSummary(summary);
  return (
    <div className="pl-meta">
      {count > 1 ? <span className="pl-found pl-selsum">{t('playlist.header.selection', { n: count, dur: formatTotal(seconds) })}</span>
        : shown >= 0 ? <span className="pl-found">{t('playlist.header.found', { n: shown, total: tracksGen(ids.length) })}</span> : meta}
    </div>
  );
}

/** Right-click on «Пауза / Продолжить»: the old «Слушать» (from the start). */
function openFromStartMenu(e: React.MouseEvent, onPlay: () => void) {
  e.preventDefault();
  useUi.setState({ menu: { kind: 'custom', x: e.clientX, y: e.clientY, items: [{ label: t('playlist.header.fromStart'), run: onPlay }] } });
}

function openSortHeaderMenu(anchor: Element, sort: SortState, onSort: (k: SortKey) => void, onReset: () => void) {
  const r = anchor.getBoundingClientRect();
  const cols: Array<[SortKey, string]> = [
    ['artist', t('playlist.table.colArtist')],
    ['title', t('playlist.table.colTitle')],
    ['album', t('playlist.table.colAlbum')],
    ['year', t('playlist.table.colYear')],
    ['dur', t('playlist.table.colTime')],
    ['plays', t('playlist.table.colPlays')],
    ['added', t('playlist.table.colAdded')],
  ];
  useUi.setState({
    menu: {
      kind: 'custom',
      x: Math.round(r.left),
      y: Math.round(r.bottom + 4),
      title: t('playlist.table.sortBy'),
      items: [
        ...cols.map(([k, label]) => ({
          label,
          mark: sort.key === k ? (sort.dir === 1 ? '↑' : '↓') : undefined,
          run: () => onSort(k),
        })),
        { t: 'sep' },
        { label: t('playlist.cmd.sortNone'), mark: !sort.key ? '✓' : undefined, run: onReset },
      ],
    },
  });
}

function PlaylistHeader({ p, ids, shown, onPlay, onShuffle, filter, setFilter, onClear, onCommit, highlight, summary, headRef, sort, onSort, onResetSort }: HeaderProps) {
  const t = useT();
  const kind = p.kind === 'normal' ? t('playlist.header.kindPlaylist') : autoKindLabel(p.rule) ?? t('playlist.header.kindSmart');
  const hasTrack = usePlayer((s) => s.trackId != null);
  // This playlist is the playback context: the primary button pauses / resumes instead of restarting from track 1.
  const mine = usePlayer((s) => (s.trackId != null && s.context?.sourceId === p.id ? (s.status === 'playing' ? 2 : 1) : 0));
  const playLabel = mine === 2 ? t('playlist.header.pause') : mine === 1 ? t('playlist.header.resume') : t('playlist.header.play');
  const smartRule = p.kind === 'auto' ? parseSmartRule(p.rule) : null;
  const canReshuffle = smartRule?.sort?.by === 'random';
  const reshuffleSmart = () => {
    if (!smartRule) return;
    const next = serializeSmartRule({ ...smartRule, seed: Math.floor(Math.random() * 0x7fffffff) });
    void api.setPlaylistRule(p.id, next).then(() => usePlaylists.getState().load());
  };
  return (
    <div className="pl-head view-enter" ref={headRef}>
      <div className="pl-head-l">
        <div className="label">{kind}</div>
        <h1 className="h1 pl-h1" title={p.name}>{p.name}</h1>
        <HeaderMeta ids={ids} shown={shown} summary={summary} />
      </div>
      <div className="pl-actions">
        <button className="btn btn-primary pl-play" onClick={mine ? () => void togglePlay() : onPlay} disabled={!ids.length} data-state={mine === 2 ? 'playing' : mine === 1 ? 'paused' : undefined}
          title={mine === 2 ? t('playlist.header.playingTitle') : mine === 1 ? t('playlist.header.pausedTitle') : playLabel}
          onContextMenu={mine ? (e) => openFromStartMenu(e, onPlay) : undefined}>
          <Icon name={mine === 2 ? 'pause' : 'playSmall'} size={14} /><span>{playLabel}</span>
        </button>
        <button className="btn pl-shuffle" onClick={onShuffle} disabled={!ids.length} title={t('playlist.header.shuffleTitle')}><Icon name="shuffle" size={15} /><span>{t('playlist.header.shuffle')}</span></button>
        {canReshuffle && <button className="btn" onClick={reshuffleSmart} title={t('smart.reshuffleTitle')} aria-label={t('smart.reshuffle')}><Icon name="refresh" size={14} /></button>}
        {hasTrack && <button className="btn pl-goto" onClick={goToPlaying} title={t('playlist.header.goto')} aria-label={t('playlist.header.gotoAria')}><Icon name="target" size={15} /></button>}
        <button className={sort.key ? 'btn pl-sort-btn on' : 'btn pl-sort-btn'} aria-haspopup="menu" title={t('playlist.table.sortBy')} aria-label={t('playlist.table.sortBy')}
          onClick={(e) => openSortHeaderMenu(e.currentTarget, sort, onSort, onResetSort)}>
          <span className="mono">{sort.key ? (sort.dir === 1 ? '↑' : '↓') : '↕'}</span>
        </button>
        <button className="btn pl-more" aria-haspopup="menu" title={t('playlist.row.more')} aria-label={t('playlist.row.more')}
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); useUi.setState({ menu: { kind: 'playlist', playlistId: p.id, x: Math.round(r.left), y: Math.round(r.bottom + 4) } }); }}>
          <Icon name="more" size={16} />
        </button>
        <label className="field pl-filter">
          <Icon name="filter" size={14} />
          <input value={filter} placeholder={t('playlist.header.filterPlaceholder')} spellCheck={false} data-pl-filter
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filter) { e.preventDefault(); e.stopPropagation(); onClear(); }
              else if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); onCommit(); }
            }} />
          <button className={highlight ? 'pl-filter-hl on' : 'pl-filter-hl'} aria-pressed={highlight} tabIndex={-1}
            title={highlight ? t('playlist.header.highlightOnTitle') : t('playlist.header.highlightOffTitle')}
            aria-label={t('playlist.header.highlightAria')}
            onClick={(e) => { e.preventDefault(); useSettings.getState().set({ filterHighlight: !highlight }); }}><Icon name="marker" size={13} /></button>
          {filter && <button className="pl-filter-x" title={t('playlist.header.clear')} onClick={onClear}><Icon name="close" size={13} /></button>}
        </label>
      </div>
    </div>
  );
}

/** Chips strip under 760px (sidebar hidden). Only this tiny component re-renders on window resize. */
function ChipsGate({ activeId }: { activeId: string }) {
  const { showChips } = useLayout();
  return showChips ? <Chips activeId={activeId} /> : null;
}

const Chips = memo(function Chips({ activeId }: { activeId: string }) {
  const t = useT();
  const list = usePlaylists((s) => s.list);
  const strip = useRef<HTMLDivElement>(null);
  const reveal = useCallback(() => strip.current?.querySelector('.pl-chip.on')?.scrollIntoView({ block: 'nearest', inline: 'center' }), []);
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeId, reveal]);
  return (
    <div ref={strip} className="pl-chips" onBlur={(e) => {
      // Tabbing through other chips scrolls them into view. Restore the open playlist when focus leaves.
      if (!e.currentTarget.contains(e.relatedTarget)) reveal();
    }}>
      {list.map((x) => <Chip key={x.id} id={x.id} name={x.name} normal={x.kind === 'normal'} active={x.id === activeId} />)}
      <button className="pl-chip pl-chip-add" title={t('sidebar.addTitle')} aria-label={t('sidebar.addTitle')} aria-haspopup="menu"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          useUi.setState({ menu: { kind: 'custom', x: Math.round(r.left), y: Math.round(r.bottom + 4), title: t('sidebar.createMenu'), items: [
            { label: t('sidebar.newPlaylist'), hint: 'Ctrl N', run: () => void createPlaylist() },
            { label: t('sidebar.newSmart'), run: () => runCommand('playlist.newSmart') },
            { label: t('sidebar.importM3u'), run: () => void importPlaylists() },
            { t: 'sep' },
            { label: t('smart.tpl.recentName'), run: () => void createSmartFromTemplate('recent-played') },
            { t: 'sep' },
            { label: t('sidebar.stats'), hint: 'Ctrl 4', run: () => runCommand('view.stats') },
          ] } });
        }}><Icon name="plus" size={13} /></button>
    </div>
  );
});

function Chip({ id, name, normal, active }: { id: string; name: string; normal: boolean; active: boolean }) {
  const t = useT();
  const playing = usePlayer((s) => (s.context?.sourceId === id && s.status !== 'stopped' ? (s.status === 'playing' ? 2 : 1) : 0));
  const ref = useRef<HTMLButtonElement>(null);
  useDropTarget(ref, {
    accepts: (d) => normal && d.kind === 'tracks',
    onDrop: (d) => { if (d.kind === 'tracks') void addToPlaylist(id, d.trackIds); },
  });
  return (
    <button ref={ref} className={active ? 'pl-chip on' : 'pl-chip'} aria-current={active ? 'page' : undefined}
      onClick={() => openPlaylist(id)} onDoubleClick={() => void playPlaylist(id)}
      onContextMenu={(e) => { e.preventDefault(); useUi.setState({ menu: { kind: 'playlist', playlistId: id, x: e.clientX, y: e.clientY } }); }}
      title={t('playlist.header.chipTitle')}>
      {playing ? <Bars paused={playing === 1} /> : null}
      <span className="ellipsis">{name}</span>
    </button>
  );
}
