/**
 * Virtualized track table (DESIGN_BRIEF §3.3): sticky sortable header, memo rows, delegated events,
 * drag-to-reorder (normal playlists, unsorted + unfiltered) with insertion line and edge autoscroll,
 * external track drops (insert at position, already-present tracks skipped), middle-button autoscroll,
 * reveal (scroll to track + flash) and per-playlist position memory:
 *   - scroll offset → settings.scroll[playlistId] (not saved while a filter is active),
 *   - cursor track  → settings.cursor[playlistId] (re-selected on return / restart).
 * Filter UX: typing scrolls to the top of the results; clearing the filter (Esc in the table or the
 * field) keeps the cursor row centred — pick a track via the filter, Esc, and you are there in context.
 * In «подсветка» mode (settings.filterHighlight) nothing is hidden: `hits` marks the matching rows instead.
 * Column widths: the separators after «Исполнитель» / «Название» in the header are drag handles
 * (settings.colWidths, px; double-click = back to the default fr layout). The last text column always stays
 * flexible, so the table fills its width whatever was dragged. While dragging only the `--cols` CSS variable
 * changes (no React renders); the width is saved on release.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TrackId } from '@/api/types';
import { undoPlaylistEdit } from '@/store/playlists';
import { useDropTarget, useMiddleAutoscroll, type DragPayload } from '@/lib/dnd';
import type { SortKey, SortState } from '@/lib/search';
import { tracksDone } from '@/lib/format';
import { headHeight } from '@/lib/theme';
import { glide, staggerIn } from '@/lib/motion';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { LibraryEmpty, useLibraryIsEmpty } from '@/features/library/LibraryEmpty';
import { usePlayer } from '@/store/player';
import { dupInfo, playingOcc, PlaylistRow } from './rows';
import { insertAt, moveIndices, sameList } from './selection';
import { flashRow, markRevealHandled, revealPending, useTrackList } from './trackList';

export interface TableCols { no: boolean; album: boolean; year: boolean }

/** User-dragged widths (px) of the resizable text columns; absent = the default fr share. */
export type ResizableCol = 'artist' | 'title';
export type ColWidths = Partial<Record<ResizableCol, number>>;
export const COL_MIN = 64;
const COL_GAP = 14;

/**
 * grid-template-columns of the table. Defaults are fr shares (1 : 1.3 : 1). A dragged column becomes a fixed
 * width, capped so the other text columns always keep COL_MIN (a `minmax(a, b px)` track would not do: the grid
 * hands free space to fr tracks first). The LAST visible text column never takes a px width — it absorbs the
 * slack — so «Название» is only sizable while «Альбом» is shown. Unknown / non-positive widths are ignored.
 */
export function gridTemplate(c: TableCols, w: ColWidths = {}): string {
  const wa = w.artist && w.artist > 0 ? Math.round(w.artist) : 0, wt = c.album && w.title && w.title > 0 ? Math.round(w.title) : 0;
  // Everything that is not a text column: fixed columns + all column gaps.
  const count = 5 + (c.no ? 1 : 0) + (c.album ? 1 : 0) + (c.year ? 1 : 0);
  const fixed = (c.no ? 36 : 0) + (c.year ? 48 : 0) + 52 + 26 + 26 + (count - 1) * COL_GAP;
  const texts = c.album ? 3 : 2;
  /** `width`, but never more than the text area minus `reserve` px for the other text columns. */
  const cap = (width: number, reserve: number) => `max(${COL_MIN}px,min(${width}px,calc(100% - ${fixed + reserve}px)))`;
  const flex = (fr: string) => `minmax(${wa || wt ? COL_MIN : 0}px,${fr})`;
  const artist = wa ? cap(wa, (texts - 1) * COL_MIN) : flex('1fr');
  const title = wt ? cap(wt, COL_MIN + (wa || COL_MIN)) : flex(c.album ? '1.3fr' : '1fr');
  const album = flex('1fr');
  return [c.no && '36px', artist, title, c.album && album, c.year && '48px', '52px', '26px', '26px'].filter(Boolean).join(' ');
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
  /** «Подсветка» mode: base indices matching the filter text (rows are not hidden); null otherwise. */
  hits?: Set<number> | null;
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
  const widths = useSettings((s) => s.colWidths) as ColWidths;
  // Same track several times in the playlist → rows need their occurrence number (see rows.tsx `playingOcc`).
  const dups = useMemo(() => dupInfo(ids), [ids]);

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
    let idx = order.findIndex((k) => ids[k] === reveal.trackId);
    // Go-to-playing in a playlist with duplicates: land on the copy that is actually playing.
    const ps = usePlayer.getState();
    if (idx >= 0 && dups && ps.trackId === reveal.trackId) {
      const n = playingOcc(ps, reveal.trackId, p.playlistId);
      const j = n > 0 ? order.findIndex((k) => ids[k] === reveal.trackId && dups.occ[k] === n) : -1;
      if (j >= 0) idx = j;
    }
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
  }, [reveal, order, ids, query, onClearFilter, controller, v, dups, p.playlistId]);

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
      toast(`${tracksDone(add.length, 'добавлен', 'добавлено')} в «${pl.name}»${skipped ? ` · ещё ${skipped} уже в плейлисте` : ''}`, { label: 'Отменить', run: () => void undoPlaylistEdit() });
    },
  });

  const items = v.getVirtualItems();
  const cols = gridTemplate(p.cols, widths);
  const empty = order.length === 0;

  return (
    <div className="tt-scroll" ref={scrollRef} tabIndex={0} data-dnd-scroll data-reorder={reorderable ? '' : undefined}
      role="grid" aria-label={`Треки: ${p.playlistName}`} aria-rowcount={order.length + 1} aria-multiselectable
      style={{ ['--cols' as string]: cols }}
      onKeyDown={(e) => {
        // Esc in the table clears an active filter first (the global Esc only blurs).
        if (e.key === 'Escape' && (p.query || p.hits) && !e.ctrlKey && !e.altKey) { e.preventDefault(); p.onClearFilter(); }
        else handlers.onKeyDown(e); // Menu key / Shift+F10 → the row menu
      }}
      onPointerDown={handlers.onPointerDown} onMouseDown={handlers.onMouseDown} onClick={handlers.onClick}
      onDoubleClick={handlers.onDoubleClick} onContextMenu={handlers.onContextMenu}>
      <div className="tt-head" role="row" aria-rowindex={1} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); openColumnsMenu(e.clientX, e.clientY); }}>
        {p.cols.no && <HeadCell k="pos" label="№" sort={p.sort} onSort={p.onSort} />}
        <HeadCell k="artist" label="Исполнитель" sort={p.sort} onSort={p.onSort} resize={<ColResizer col="artist" cols={p.cols} scrollRef={scrollRef} />} />
        <HeadCell k="title" label="Название" sort={p.sort} onSort={p.onSort} resize={p.cols.album ? <ColResizer col="title" cols={p.cols} scrollRef={scrollRef} /> : undefined} />
        {p.cols.album && <HeadCell k="album" label="Альбом" sort={p.sort} onSort={p.onSort} />}
        {p.cols.year && <HeadCell k="year" label="Год" right sort={p.sort} onSort={p.onSort} />}
        <HeadCell k="dur" label="Время" right sort={p.sort} onSort={p.onSort} />
        <span aria-hidden /><span aria-hidden />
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
        <div className="tt-body" ref={bodyRef} role="rowgroup" style={{ height: v.getTotalSize() }}>
          {items.map((it) => {
            const k = order[it.index];
            return (
              <PlaylistRow key={it.key} i={it.index} k={k} id={ids[k]} top={it.start - headH} sel={sel}
                showNo={p.cols.no} showAlbum={p.cols.album} showYear={p.cols.year}
                src={p.playlistId} dup={dups ? dups.occ[k] : 0} dupN={dups ? dups.cnt[k] : 1} hit={p.hits ? p.hits.has(k) : false} />
            );
          })}
          <div className="tt-line" ref={lineRef} />
        </div>
      )}
    </div>
  );
});

/** Right-click on the table header: show / hide the optional columns (same switches as «Оформление» → Список треков). */
function openColumnsMenu(x: number, y: number) {
  const st = useSettings.getState(), c = st.columns;
  const flip = (k: keyof typeof c) => () => { const cur = useSettings.getState(); cur.set({ columns: { ...cur.columns, [k]: !cur.columns[k] } }); };
  useUi.setState({ menu: { kind: 'custom', x, y, title: 'Колонки', items: [
    { label: '№', mark: c.no ? '✓' : undefined, run: flip('no') },
    { label: 'Альбом', mark: c.album ? '✓' : undefined, run: flip('album') },
    { label: 'Год', mark: c.year ? '✓' : undefined, run: flip('year') },
    { t: 'sep' },
    { label: 'Сбросить ширину колонок', disabled: !Object.keys(st.colWidths).length, run: () => useSettings.getState().set({ colWidths: {} }) },
  ] } });
}

function HeadCell({ k, label, right, sort, onSort, resize }: { k: SortKey; label: string; right?: boolean; sort: SortState; onSort: (k: SortKey) => void; resize?: ReactNode }) {
  const on = sort.key === k;
  const ariaSort = on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none';
  const text = k === 'artist' || k === 'title' || k === 'album';
  const btn = (
    // The grid child carries the columnheader role: the wrapper for text columns, the button itself otherwise.
    <button className={'tt-h' + (on ? ' on' : '') + (right ? ' r' : '')} onClick={() => onSort(k)} tabIndex={-1}
      role={text ? undefined : 'columnheader'} aria-sort={text ? undefined : ariaSort}
      title={on ? (sort.dir === 1 ? 'По возрастанию — нажмите для убывания' : 'По убыванию — нажмите для сброса') : 'Сортировать'}>
      {label}{on && <span className="tt-arrow" aria-hidden>{sort.dir === 1 ? '↑' : '↓'}</span>}
    </button>
  );
  // Text columns get a wrapper so the resize handle can sit in the column gap, outside the (clipped) button.
  return text ? <div className="tt-hc" data-col={k} role="columnheader" aria-sort={ariaSort}>{btn}{resize}</div> : btn;
}

/**
 * Drag handle on the right edge of a text column header. Drag = set that column's width (clamped so every
 * other text column keeps COL_MIN); double-click = forget the width. Writes `--cols` directly while dragging.
 */
function ColResizer({ col, cols, scrollRef }: { col: ResizableCol; cols: TableCols; scrollRef: RefObject<HTMLDivElement | null> }) {
  const drag = useRef<{ x: number; w: number; max: number; cur: number } | null>(null);
  const saved = (): ColWidths => ({ ...(useSettings.getState().colWidths as ColWidths) });
  return (
    <span className="tt-rs" role="separator" aria-orientation="vertical" title="Потяните, чтобы изменить ширину колонки · двойной клик — сброс"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        const w = saved(); delete w[col];
        useSettings.getState().set({ colWidths: w });
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        const cell = e.currentTarget.parentElement!, head = cell.parentElement!;
        const w = cell.getBoundingClientRect().width;
        // Room the other text columns can give up.
        let spare = 0;
        for (const c of head.querySelectorAll<HTMLElement>('.tt-hc')) if (c !== cell) spare += Math.max(0, c.getBoundingClientRect().width - COL_MIN);
        drag.current = { x: e.clientX, w, max: w + spare, cur: w };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.classList.add('on');
      }}
      onPointerMove={(e) => {
        const d = drag.current; if (!d) return;
        d.cur = Math.round(Math.max(COL_MIN, Math.min(d.max, d.w + e.clientX - d.x)));
        scrollRef.current?.style.setProperty('--cols', gridTemplate(cols, { ...saved(), [col]: d.cur }));
      }}
      onPointerUp={(e) => {
        const d = drag.current; drag.current = null;
        e.currentTarget.classList.remove('on');
        if (!d || Math.abs(d.cur - d.w) < 1) return; // a plain click changes nothing
        useSettings.getState().set({ colWidths: { ...saved(), [col]: d.cur } });
      }}
      onPointerCancel={(e) => {
        drag.current = null; e.currentTarget.classList.remove('on');
        scrollRef.current?.style.setProperty('--cols', gridTemplate(cols, saved()));
      }}
    />
  );
}
