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
import { addToPlaylist, goToPlaying, openPlaylist, playPlaylist, playTracks, startIndex } from '@/actions';
import { Icon } from '@/components/Icon';
import { useLayout } from '@/hooks/useLayout';
import { t, useT } from '@/i18n';
import { useDropTarget } from '@/lib/dnd';
import { computeOrder, filterOrder, nextSort, NO_SORT, type SortKey, type SortState } from '@/lib/search';
import { useRowHeight } from '@/lib/theme';
import { tracksGen } from '@/lib/format';
import { getTrack, useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { autoKindLabel, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { listMeta, metaLine, usePlaylistIds } from './data';
import { finder, getActiveList, sorter } from './trackList';
import { TrackTable, type TableCols } from './TrackTable';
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

/** Main-area width flags via ResizeObserver (re-renders only when a breakpoint is crossed). */
function useWidthFlags(ref: React.RefObject<HTMLElement | null>) {
  const [f, setF] = useState({ album: true, year: true });
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const apply = (w: number) => setF((o) => (o.album === w >= 720 && o.year === w >= 560 ? o : { album: w >= 720, year: w >= 560 }));
    apply(el.clientWidth);
    const ro = new ResizeObserver(([e]) => apply(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return f;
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
  // Column sort is remembered per playlist.
  const [sort, setSortState] = useState<SortState>(() => useSettings.getState().sorts[p.id] ?? NO_SORT);
  const setSort = useCallback((next: SortState) => {
    setSortState(next);
    const s = useSettings.getState(); const sorts = { ...s.sorts };
    if (next.key) sorts[p.id] = { key: next.key, dir: next.dir }; else delete sorts[p.id];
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
  const wf = useWidthFlags(rootRef);
  const colSettings = useSettings((s) => s.columns);
  const rowH = useRowHeight();
  const cols: TableCols = useMemo(() => ({ no: colSettings.no, album: colSettings.album && wf.album, year: colSettings.year && wf.year }), [colSettings, wf]);

  const sortRef = useRef(sort); sortRef.current = sort;
  const onSort = useCallback((k: SortKey) => setSort(nextSort(sortRef.current, k)), [setSort]);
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

  return (
    <div className="pl-view" ref={rootRef}>
      <PlaylistHeader p={p} ids={ids} shown={query ? (hits ? hits.size : order.length) : -1} highlight={highlight}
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
        sort={sort} onSort={onSort} cols={cols} rowH={rowH} query={highlight ? '' : query} hits={hits} onClearFilter={clearFilter} onOpenLibrary={openLibrary} />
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
}

function PlaylistHeader({ p, ids, shown, onPlay, onShuffle, filter, setFilter, onClear, onCommit, highlight }: HeaderProps) {
  const t = useT();
  const version = useLibrary((s) => s.version);
  const meta = useMemo(() => metaLine(listMeta(ids)), [ids, version, t]);
  const kind = p.kind === 'normal' ? t('playlist.header.kindPlaylist') : autoKindLabel(p.rule) ?? t('playlist.header.kindSmart');
  const hasTrack = usePlayer((s) => s.trackId != null);
  return (
    <div className="pl-head view-enter">
      <div className="pl-head-l">
        <div className="label">{kind}</div>
        <h1 className="h1 pl-h1" title={p.name}>{p.name}</h1>
        <div className="pl-meta">{shown >= 0 ? <span className="pl-found">{t('playlist.header.found', { n: shown, total: tracksGen(ids.length) })}</span> : meta}</div>
      </div>
      <div className="pl-actions">
        <button className="btn btn-primary pl-play" onClick={onPlay} disabled={!ids.length} title={t('playlist.header.play')}><Icon name="playSmall" size={14} /><span>{t('playlist.header.play')}</span></button>
        <button className="btn pl-shuffle" onClick={onShuffle} disabled={!ids.length} title={t('playlist.header.shuffleTitle')}><Icon name="shuffle" size={15} /><span>{t('playlist.header.shuffle')}</span></button>
        {hasTrack && <button className="btn pl-goto" onClick={goToPlaying} title={t('playlist.header.goto')} aria-label={t('playlist.header.gotoAria')}><Icon name="target" size={15} /></button>}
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
  const list = usePlaylists((s) => s.list);
  return (
    <div className="pl-chips">
      {list.map((x) => <Chip key={x.id} id={x.id} name={x.name} normal={x.kind === 'normal'} active={x.id === activeId} />)}
    </div>
  );
});

function Chip({ id, name, normal, active }: { id: string; name: string; normal: boolean; active: boolean }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  useDropTarget(ref, {
    accepts: (d) => normal && d.kind === 'tracks',
    onDrop: (d) => { if (d.kind === 'tracks') void addToPlaylist(id, d.trackIds); },
  });
  return <button ref={ref} className={active ? 'pl-chip on' : 'pl-chip'} onClick={() => openPlaylist(id)} onDoubleClick={() => void playPlaylist(id)} title={t('playlist.header.chipTitle')}>{name}</button>;
}
