/**
 * Virtualized track table (DESIGN_BRIEF §3.3): sticky sortable header, memo rows, delegated events,
 * drag-to-reorder (normal playlists, unsorted + unfiltered) with insertion line and edge autoscroll,
 * external track drops (insert at position), middle-button autoscroll, per-playlist scroll memory
 * and reveal (scroll to track + flash).
 */
import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TrackId } from '@/api/types';
import { useDropTarget, useMiddleAutoscroll, type DragPayload } from '@/lib/dnd';
import type { SortKey, SortState } from '@/lib/search';
import { tracksWord } from '@/lib/format';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { PlaylistRow } from './rows';
import { insertAt, moveIndices, sameList } from './selection';
import { useTrackList } from './trackList';

export const HEAD_H = 34;

export interface TableCols { no: boolean; album: boolean; year: boolean }

export function gridTemplate(c: TableCols): string {
  return [c.no && '36px', 'minmax(0,1fr)', 'minmax(0,1.3fr)', c.album && 'minmax(0,1fr)', c.year && '48px', '52px', '26px', '26px'].filter(Boolean).join(' ');
}

interface Props {
  playlistId: string;
  playlistName: string;
  /** Normal (editable) playlist. */
  normal: boolean;
  ids: TrackId[];
  order: number[];
  sort: SortState;
  onSort: (k: SortKey) => void;
  cols: TableCols;
  rowH: number;
  query: string;
  onClearFilter: () => void;
  onOpenLibrary: () => void;
}

/** Last handled reveal request (module-level so a remount after openPlaylist still handles it once). */
let handledRevealAt = 0;

export const TrackTable = memo(function TrackTable(p: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const { order, ids, rowH } = p;
  const reorderable = p.normal && !p.query && !p.sort.key;

  const v = useVirtualizer({
    count: order.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowH,
    overscan: 12,
    scrollMargin: HEAD_H,
    scrollPaddingStart: HEAD_H,
    initialOffset: () => useSettings.getState().scroll[p.playlistId] ?? 0,
  });
  useEffect(() => { v.measure(); }, [rowH, v]);

  const { sel, controller, handlers } = useTrackList({
    base: ids, order, sourceId: p.playlistId, sourceName: p.playlistName,
    fromPlaylistId: p.normal ? p.playlistId : undefined,
    containerRef: scrollRef,
    scrollToIndex: (i) => v.scrollToIndex(i, { align: 'auto' }),
    pageSize: () => Math.floor(((scrollRef.current?.clientHeight ?? 400) - HEAD_H) / rowH),
  });

  useMiddleAutoscroll(scrollRef);

  // ---- scroll memory: restore on mount, save on scroll end ----
  useLayoutEffect(() => {
    const el = scrollRef.current; const saved = useSettings.getState().scroll[p.playlistId];
    if (el && saved) el.scrollTop = saved;
  }, []);
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    // Track the offset ourselves: on unmount the element is already detached (scrollTop reads 0).
    let top = el.scrollTop;
    const save = () => {
      t = undefined;
      const s = useSettings.getState(); const v = Math.round(top);
      if ((s.scroll[p.playlistId] ?? 0) !== v) s.set({ scroll: { ...s.scroll, [p.playlistId]: v } });
    };
    const onScroll = () => { top = el.scrollTop; clearTimeout(t); t = setTimeout(save, 180); };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { el.removeEventListener('scroll', onScroll); if (t) { clearTimeout(t); save(); } };
  }, [p.playlistId]);

  // ---- reveal: scroll the track into the centre, select + flash it ----
  const reveal = useUi((s) => s.reveal);
  useEffect(() => {
    if (!reveal || reveal.at <= handledRevealAt || Date.now() - reveal.at > 3000) return;
    const idx = order.findIndex((k) => ids[k] === reveal.trackId);
    if (idx < 0) {
      if (p.query && ids.includes(reveal.trackId)) p.onClearFilter(); // effect re-runs with the unfiltered order
      else handledRevealAt = reveal.at;
      return;
    }
    handledRevealAt = reveal.at;
    controller.selectIndex(idx);
    v.scrollToIndex(idx, { align: 'center' });
    let n = 0;
    const flash = () => {
      const row = bodyRef.current?.querySelector<HTMLElement>(`[data-i="${idx}"]`);
      if (!row) { if (++n < 10) requestAnimationFrame(flash); return; }
      row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
      row.addEventListener('animationend', () => row.classList.remove('flash'), { once: true });
    };
    requestAnimationFrame(() => requestAnimationFrame(flash));
    scrollRef.current?.focus({ preventScroll: true });
  }, [reveal, order, ids, p, controller, v]);

  // ---- drop: reorder within the playlist / insert external tracks ----
  const dropIndex = (y: number) => {
    const r = bodyRef.current!.getBoundingClientRect();
    return Math.max(0, Math.min(order.length, Math.round((y - r.top) / rowH)));
  };
  const hideLine = () => { if (lineRef.current) lineRef.current.style.display = 'none'; };
  useDropTarget(scrollRef, {
    accepts: (d: DragPayload) => d.kind === 'tracks' && p.normal && (reorderable || d.fromPlaylistId !== p.playlistId),
    onOver: (_d, pt) => {
      const line = lineRef.current; if (!line) return;
      if (!reorderable) { line.style.display = 'none'; return; }
      line.style.display = 'block';
      line.style.transform = `translateY(${dropIndex(pt.y) * rowH - 1}px)`;
    },
    onLeave: hideLine,
    onDrop: (d, pt) => {
      hideLine();
      if (d.kind !== 'tracks') return;
      const pl = usePlaylists.getState().byId(p.playlistId); if (!pl || pl.kind !== 'normal') return;
      if (d.fromPlaylistId === p.playlistId && d.fromIndices) {
        const at = dropIndex(pt.y);
        const res = moveIndices(pl.trackIds, d.fromIndices, at);
        if (sameList(res.list, pl.trackIds)) return;
        controller.setPending(res.indices);
        void usePlaylists.getState().edit(pl.id, res.list, `Перемещение в «${pl.name}»`);
        return;
      }
      const at = reorderable ? dropIndex(pt.y) : pl.trackIds.length;
      const start = Math.min(at, pl.trackIds.length);
      controller.setPending(d.trackIds.map((_, j) => start + j));
      void usePlaylists.getState().edit(pl.id, insertAt(pl.trackIds, at, d.trackIds), `Добавление в «${pl.name}»`);
      toast(`${tracksWord(d.trackIds.length)} → «${pl.name}»`, { label: 'Отменить', run: () => void import('@/store/playlists').then((m) => m.undoPlaylistEdit()) });
    },
  });

  const items = v.getVirtualItems();
  const cols = gridTemplate(p.cols);
  const empty = order.length === 0;

  return (
    <div className="tt-scroll" ref={scrollRef} tabIndex={0} data-dnd-scroll data-reorder={reorderable ? '' : undefined}
      style={{ ['--cols' as string]: cols }}
      onPointerDown={handlers.onPointerDown} onMouseDown={handlers.onMouseDown} onClick={handlers.onClick}
      onDoubleClick={handlers.onDoubleClick} onContextMenu={handlers.onContextMenu}>
      <div className="tt-head">
        {p.cols.no && <HeadCell k="pos" label="№" sort={p.sort} onSort={p.onSort} />}
        <HeadCell k="artist" label="Исполнитель" sort={p.sort} onSort={p.onSort} />
        <HeadCell k="title" label="Название" sort={p.sort} onSort={p.onSort} />
        {p.cols.album && <HeadCell k="album" label="Альбом" sort={p.sort} onSort={p.onSort} />}
        {p.cols.year && <HeadCell k="year" label="Год" right sort={p.sort} onSort={p.onSort} />}
        <HeadCell k="dur" label="Время" right sort={p.sort} onSort={p.onSort} />
        <span /><span />
      </div>
      {empty ? (
        <div className="tt-empty">
          {ids.length && p.query ? (
            <>
              <div className="tt-empty-t">Ничего не найдено</div>
              <div className="tt-empty-s">В этом плейлисте нет треков по запросу «{p.query}».</div>
              <button className="btn btn-sm tt-empty-b" onClick={p.onClearFilter}>Сбросить фильтр</button>
            </>
          ) : (
            <>
              <div className="tt-empty-t">Плейлист пуст</div>
              <div className="tt-empty-s">Перетащите файлы в окно или добавьте альбом из библиотеки.</div>
              <button className="btn btn-sm tt-empty-b" onClick={p.onOpenLibrary}>Открыть библиотеку</button>
            </>
          )}
        </div>
      ) : (
        <div className="tt-body" ref={bodyRef} style={{ height: v.getTotalSize() }}>
          {items.map((it) => {
            const k = order[it.index];
            return (
              <PlaylistRow key={it.key} i={it.index} k={k} id={ids[k]} top={it.start - HEAD_H} sel={sel}
                showNo={p.cols.no} showAlbum={p.cols.album} showYear={p.cols.year} />
            );
          })}
          <div className="tt-line" ref={lineRef} />
        </div>
      )}
    </div>
  );
});

function HeadCell({ k, label, right, sort, onSort }: { k: SortKey; label: string; right?: boolean; sort: SortState; onSort: (k: SortKey) => void }) {
  const on = sort.key === k;
  return (
    <button className={'tt-h' + (on ? ' on' : '') + (right ? ' r' : '')} onClick={() => onSort(k)} tabIndex={-1}
      title={on ? (sort.dir === 1 ? 'По возрастанию — нажмите для убывания' : 'По убыванию — нажмите для сброса') : 'Сортировать'}>
      {label}{on && <span className="tt-arrow">{sort.dir === 1 ? '↑' : '↓'}</span>}
    </button>
  );
}
