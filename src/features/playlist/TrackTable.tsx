/**
 * Virtualized track table (DESIGN_BRIEF §3.3): sticky sortable header, memo rows, delegated events,
 * drag-to-reorder (normal playlists, unsorted + unfiltered) with insertion line and edge autoscroll,
 * external track drops (insert at position, already-present tracks skipped), middle-button autoscroll,
 * reveal (scroll to track + flash) and per-playlist position memory:
 *   - scroll offset → settings.scroll[playlistId] (not saved while a filter is active),
 *   - cursor track  → settings.cursor[playlistId] (re-selected on return / restart).
 * Filter UX: typing scrolls to the top of the results; clearing the filter (Esc in the table or the
 * field) keeps the cursor row centred — pick a track via the filter, Esc, and you are there in context.
 */
import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TrackId } from '@/api/types';
import { undoPlaylistEdit } from '@/store/playlists';
import { useDropTarget, useMiddleAutoscroll, type DragPayload } from '@/lib/dnd';
import type { SortKey, SortState } from '@/lib/search';
import { tracksWord } from '@/lib/format';
import { headHeight } from '@/lib/theme';
import { glide, staggerIn } from '@/lib/motion';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { LibraryEmpty, useLibraryIsEmpty } from '@/features/library/LibraryEmpty';
import { PlaylistRow } from './rows';
import { insertAt, moveIndices, sameList } from './selection';
import { flashRow, markRevealHandled, revealPending, useTrackList } from './trackList';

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
  /** Row height in CSS px (device-pixel snapped, see lib/theme.ts). */
  rowH: number;
  query: string;
  onClearFilter: () => void;
  onOpenLibrary: () => void;
}

export const TrackTable = memo(function TrackTable(p: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const { order, ids, rowH } = p;
  const headH = headHeight();
  const reorderable = p.normal && !p.query && !p.sort.key;
  const libraryEmpty = useLibraryIsEmpty();

  const v = useVirtualizer({
    count: order.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowH,
    overscan: 8,
    scrollMargin: headH,
    scrollPaddingStart: headH,
    initialOffset: () => useSettings.getState().scroll[p.playlistId] ?? 0,
  });
  useEffect(() => { v.measure(); }, [rowH, headH, v]);

  const { sel, controller, handlers } = useTrackList({
    base: ids, order, sourceId: p.playlistId, sourceName: p.playlistName,
    fromPlaylistId: p.normal ? p.playlistId : undefined,
    containerRef: scrollRef,
    scrollToIndex: (i) => v.scrollToIndex(i, { align: 'auto' }),
    pageSize: () => Math.floor(((scrollRef.current?.clientHeight ?? 400) - headH) / rowH),
  });

  useMiddleAutoscroll(scrollRef);

  // ---- position memory: scroll + cursor track, restored on mount, saved when idle ----
  useLayoutEffect(() => {
    const el = scrollRef.current; const s = useSettings.getState();
    const saved = s.scroll[p.playlistId];
    if (el && saved) el.scrollTop = saved;
    const c = s.cursor[p.playlistId];
    if (c) {
      const k = ids[c.i] === c.id ? c.i : ids.indexOf(c.id);
      const i = k < 0 ? -1 : order.indexOf(k);
      if (i >= 0) controller.selectIndex(i);
    }
    // Playlist switch: the visible rows cascade in once (≤120 ms; never on scroll — rows mounted later don't animate).
    const body = bodyRef.current;
    if (el && body) requestAnimationFrame(() => {
      const top = el.scrollTop, bottom = top + el.clientHeight;
      const rows = [...body.querySelectorAll<HTMLElement>('.tt-row')]
        .filter((r) => { const y = headH + Number(r.dataset.i) * rowH; return y + rowH > top && y < bottom; })
        .sort((a, b) => Number(a.dataset.i) - Number(b.dataset.i));
      staggerIn(rows);
    });
  }, []); // mount only
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    // Track the offset ourselves: on unmount the element is already detached (scrollTop reads 0).
    let top = el.scrollTop;
    const save = () => {
      t = undefined;
      if (useUi.getState().filter[p.playlistId]) return; // a filtered offset is meaningless for the full list
      const s = useSettings.getState(); const y = Math.round(top);
      if ((s.scroll[p.playlistId] ?? 0) !== y) s.set({ scroll: { ...s.scroll, [p.playlistId]: y } });
    };
    const onScroll = () => { top = el.scrollTop; clearTimeout(t); t = setTimeout(save, 180); };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { el.removeEventListener('scroll', onScroll); if (t) { clearTimeout(t); save(); } };
  }, [p.playlistId]);
  const idsRef = useRef(ids); idsRef.current = ids;
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const save = () => {
      t = undefined;
      const k = sel.cursorKey; const id = idsRef.current[k];
      const s = useSettings.getState(); const cur = s.cursor[p.playlistId];
      if (id === undefined) { if (cur) { const c = { ...s.cursor }; delete c[p.playlistId]; s.set({ cursor: c }); } return; }
      if (!cur || cur.id !== id || cur.i !== k) s.set({ cursor: { ...s.cursor, [p.playlistId]: { id, i: k } } });
    };
    const off = sel.subscribeAny(() => { clearTimeout(t); t = setTimeout(save, 400); });
    return () => { off(); if (t) { clearTimeout(t); save(); } };
  }, [sel, p.playlistId]);

  // ---- filter: new text → top of the results; cleared → cursor row centred ----
  const prevQuery = useRef(p.query);
  useLayoutEffect(() => {
    const was = prevQuery.current; prevQuery.current = p.query;
    if (was === p.query) return;
    const i = !p.query ? controller.cursorIndex() : -1;
    if (i >= 0) v.scrollToIndex(i, { align: 'center' });
    else if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [p.query, controller, v]);

  // ---- reveal: scroll the track into the centre, select + flash it ----
  const reveal = useUi((s) => s.reveal);
  const { query, onClearFilter } = p;
  useEffect(() => {
    if (!revealPending(reveal)) return;
    const idx = order.findIndex((k) => ids[k] === reveal.trackId);
    if (idx < 0) {
      if (query && ids.includes(reveal.trackId)) onClearFilter(); // effect re-runs with the unfiltered order
      else markRevealHandled(reveal);
      return;
    }
    markRevealHandled(reveal);
    controller.selectIndex(idx);
    v.scrollToIndex(idx, { align: 'center' });
    flashRow(bodyRef.current, idx);
    scrollRef.current?.focus({ preventScroll: true });
  }, [reveal, order, ids, query, onClearFilter, controller, v]);

  // ---- after a reorder drop: visible rows glide from their old slots (FLIP on the `translate` property) ----
  const glideFrom = useRef<number[] | null>(null);
  useLayoutEffect(() => {
    const from = glideFrom.current; glideFrom.current = null;
    const body = bodyRef.current, el = scrollRef.current; if (!from || !body || !el) return;
    const span = el.clientHeight * 1.5;
    for (const row of body.querySelectorAll<HTMLElement>('.tt-row')) {
      const i = Number(row.dataset.i), dy = (from[i] - i) * rowH;
      if (from[i] !== undefined && dy && Math.abs(dy) < span) glide(row, 0, dy);
    }
  }, [ids, rowH]);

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
        glideFrom.current = res.from;
        void usePlaylists.getState().edit(pl.id, res.list, `Перемещение в «${pl.name}»`);
        return;
      }
      // External drop: same rule as dropping on the sidebar — tracks already in the playlist are skipped.
      const have = new Set(pl.trackIds); const add = [...new Set(d.trackIds)].filter((x) => !have.has(x));
      if (!add.length) { toast(`Уже в «${pl.name}»`); return; }
      const at = reorderable ? dropIndex(pt.y) : pl.trackIds.length;
      const start = Math.min(at, pl.trackIds.length);
      controller.setPending(add.map((_, j) => start + j));
      void usePlaylists.getState().edit(pl.id, insertAt(pl.trackIds, at, add), `Добавление в «${pl.name}»`);
      const skipped = d.trackIds.length - add.length;
      toast(`${tracksWord(add.length)} → «${pl.name}»${skipped ? ` · ${skipped} уже были` : ''}`, { label: 'Отменить', run: () => void undoPlaylistEdit() });
    },
  });

  const items = v.getVirtualItems();
  const cols = gridTemplate(p.cols);
  const empty = order.length === 0;

  return (
    <div className="tt-scroll" ref={scrollRef} tabIndex={0} data-dnd-scroll data-reorder={reorderable ? '' : undefined}
      style={{ ['--cols' as string]: cols }}
      onKeyDown={(e) => {
        // Esc in the table clears an active filter first (the global Esc only blurs).
        if (e.key === 'Escape' && p.query && !e.ctrlKey && !e.altKey) { e.preventDefault(); p.onClearFilter(); }
      }}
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
        libraryEmpty && !query ? <LibraryEmpty /> : (
          <div className="tt-empty">
            {ids.length && query ? (
              <>
                <div className="tt-empty-t">Ничего не найдено</div>
                <div className="tt-empty-s">В этом плейлисте нет треков по запросу «{query}».</div>
                <button className="btn btn-sm tt-empty-b" onClick={onClearFilter}>Сбросить фильтр</button>
              </>
            ) : (
              <>
                <div className="tt-empty-t">Плейлист пуст</div>
                <div className="tt-empty-s">{p.normal ? 'Перетащите файлы в окно или добавьте альбом из библиотеки.' : 'Пока нет треков, подходящих под правило этого умного плейлиста.'}</div>
                <button className="btn btn-sm tt-empty-b" onClick={p.onOpenLibrary}>Открыть библиотеку</button>
              </>
            )}
          </div>
        )
      ) : (
        <div className="tt-body" ref={bodyRef} style={{ height: v.getTotalSize() }}>
          {items.map((it) => {
            const k = order[it.index];
            return (
              <PlaylistRow key={it.key} i={it.index} k={k} id={ids[k]} top={it.start - headH} sel={sel}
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
