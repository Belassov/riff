/**
 * Main → Плейлист (DESIGN_BRIEF §3.3): header (kind label, H1, meta, Слушать / Перемешать / filter),
 * playlist chips strip under 760px, virtualized track table.
 * The pane is keyed by playlist id: switching playlists remounts it (resets sort/selection, restores scroll).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/api';
import type { Playlist, TrackId } from '@/api/types';
import { addToPlaylist, openPlaylist, playTracks } from '@/actions';
import { Icon } from '@/components/Icon';
import { useLayout } from '@/hooks/useLayout';
import { useDropTarget } from '@/lib/dnd';
import { computeOrder, nextSort, NO_SORT, type SortKey, type SortState } from '@/lib/search';
import { getTrack, useLibrary } from '@/store/library';
import { AUTO_KIND_LABEL, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { listMeta, metaLine, usePlaylistIds } from './data';
import { TrackTable, type TableCols } from './TrackTable';
import './playlist.css';

export function PlaylistView() {
  const id = useUi((s) => s.activePlaylistId);
  const p = usePlaylists((s) => s.list.find((x) => x.id === id) ?? s.list[0]);
  if (!p) return <div className="pl-view" />;
  return <PlaylistPane key={p.id} p={p} />;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { if (Object.is(v, value)) return; const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms, v]);
  return v;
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

function PlaylistPane({ p }: { p: Playlist }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const ids = usePlaylistIds(p);
  const version = useLibrary((s) => s.version);
  const [text, setText] = useState(() => useUi.getState().filter[p.id] ?? '');
  const query = useDebounced(text, 80);
  const [sort, setSort] = useState<SortState>(NO_SORT);
  useEffect(() => {
    if ((useUi.getState().filter[p.id] ?? '') !== query) useUi.setState((s) => ({ filter: { ...s.filter, [p.id]: query } }));
  }, [p.id, query]);

  const order = useMemo(() => computeOrder(ids, query, sort, getTrack), [ids, query, sort, version]);
  const wf = useWidthFlags(rootRef);
  const colSettings = useSettings((s) => s.columns);
  const rowH = useSettings((s) => (s.density === 'compact' ? 30 : 38));
  const cols: TableCols = useMemo(() => ({ no: colSettings.no, album: colSettings.album && wf.album, year: colSettings.year && wf.year }), [colSettings, wf]);

  const onSort = useCallback((k: SortKey) => setSort((s) => nextSort(s, k)), []);
  const clearFilter = useCallback(() => setText(''), []);
  const visibleIds = (): TrackId[] => order.map((k) => ids[k]);

  return (
    <div className="pl-view" ref={rootRef}>
      <PlaylistHeader p={p} ids={ids}
        onPlay={() => void playTracks(visibleIds(), 0, p.id, p.name)}
        onShuffle={() => { const v = visibleIds(); if (!v.length) return; void api.setShuffle(true).then(() => playTracks(v, Math.floor(Math.random() * v.length), p.id, p.name)); }}
        filter={text} setFilter={setText} />
      <ChipsGate activeId={p.id} />
      <TrackTable playlistId={p.id} playlistName={p.name} normal={p.kind === 'normal'} ids={ids} order={order}
        sort={sort} onSort={onSort} cols={cols} rowH={rowH} query={query} onClearFilter={clearFilter} onOpenLibrary={openLibrary} />
    </div>
  );
}

interface HeaderProps {
  p: Playlist; ids: TrackId[];
  onPlay: () => void; onShuffle: () => void;
  filter: string; setFilter: (s: string) => void;
}

function PlaylistHeader({ p, ids, onPlay, onShuffle, filter, setFilter }: HeaderProps) {
  const version = useLibrary((s) => s.version);
  const meta = useMemo(() => metaLine(listMeta(ids)), [ids, version]);
  const kind = p.kind === 'normal' ? 'Плейлист' : AUTO_KIND_LABEL[p.rule ?? ''] ?? 'Умный плейлист';
  return (
    <div className="pl-head">
      <div className="pl-head-l">
        <div className="label">{kind}</div>
        <h1 className="h1 pl-h1">{p.name}</h1>
        <div className="pl-meta">{meta}</div>
      </div>
      <div className="pl-actions">
        <button className="btn btn-primary" onClick={onPlay} disabled={!ids.length}><Icon name="playSmall" size={14} />Слушать</button>
        <button className="btn pl-shuffle" onClick={onShuffle} disabled={!ids.length} title="Перемешать и слушать"><Icon name="shuffle" size={15} />Перемешать</button>
        <label className="field pl-filter">
          <Icon name="filter" size={14} />
          <input value={filter} placeholder="Фильтр плейлиста" spellCheck={false} data-pl-filter
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && filter) { e.preventDefault(); setFilter(''); }
              else if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); (document.querySelector('.tt-scroll') as HTMLElement | null)?.focus(); }
            }} />
          {filter && <button className="pl-filter-x" title="Сбросить" onClick={() => setFilter('')}><Icon name="close" size={13} /></button>}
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
  const ref = useRef<HTMLButtonElement>(null);
  useDropTarget(ref, {
    accepts: (d) => normal && d.kind === 'tracks',
    onDrop: (d) => { if (d.kind === 'tracks') void addToPlaylist(id, d.trackIds); },
  });
  return <button ref={ref} className={active ? 'pl-chip on' : 'pl-chip'} onClick={() => openPlaylist(id)}>{name}</button>;
}
