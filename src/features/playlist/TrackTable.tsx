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
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TrackId } from '@/api/types';
import { undoPlaylistEdit } from '@/store/playlists';
import { useDropTarget, useMiddleAutoscroll, type DragPayload } from '@/lib/dnd';
import type { SortKey, SortState } from '@/lib/search';
import { t, useT } from '@/i18n';
import { headHeight } from '@/lib/theme';
import { glide, staggerIn } from '@/lib/motion';
import { usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { toast, useUi } from '@/store/ui';
import { LibraryEmpty, useLibraryIsEmpty } from '@/features/library/LibraryEmpty';
import { runCommand } from '@/commands/registry';
import { getTrack, useLibrary } from '@/store/library';
import { restoredTrackId, usePlayer } from '@/store/player';
import { motionOn } from '@/lib/motion';
import { dupInfo, playingOcc, PlaylistRow } from './rows';
import { insertAt, moveIndices, sameList } from './selection';
import type { SelSummary } from './selSummary';
import { flashRow, markRevealHandled, revealPending, useTrackList } from './trackList';
import { useColumnFit } from './columnFit';

/** Any track of the local library (Spotify tracks have negative ids and are not «missing files»). */
function hasLocalTrack(tracks: ReadonlyMap<TrackId, unknown>): boolean {
  for (const id of tracks.keys()) if (id > 0) return true;
  return false;
}

/** The first table of the session may reveal the restored track (see the mount effect). */
let bootReveal = true;

export interface TableCols { no: boolean; album: boolean; year: boolean; loved?: boolean; format?: boolean; plays?: boolean; added?: boolean }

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
  const count = 5 + (c.no ? 1 : 0) + (c.loved ? 1 : 0) + (c.album ? 1 : 0) + (c.year ? 1 : 0) + (c.format ? 1 : 0) + (c.plays ? 1 : 0) + (c.added ? 1 : 0);
  const fixed = (c.no ? 36 : 0) + (c.loved ? 26 : 0) + (c.year ? 48 : 0) + (c.format ? 90 : 0) + (c.plays ? 42 : 0) + (c.added ? 72 : 0) + 52 + 26 + 26 + (count - 1) * COL_GAP;
  const texts = c.album ? 3 : 2;
  /** `width`, but never more than the text area minus `reserve` px for the other text columns. */
  const cap = (width: number, reserve: number) => `max(${COL_MIN}px,min(${width}px,calc(100% - ${fixed + reserve}px)))`;
  const flex = (fr: string) => `minmax(${wa || wt ? COL_MIN : 0}px,${fr})`;
  const artist = wa ? cap(wa, (texts - 1) * COL_MIN) : flex('1fr');
  const title = wt ? cap(wt, COL_MIN + (wa || COL_MIN)) : flex(c.album ? '1.3fr' : '1fr');
  const album = flex('1fr');
  return [
    c.no && '36px',
    c.loved && '26px',
    artist,
    title,
    c.album && album,
    c.year && '48px',
    c.format && '90px',
    c.plays && '42px',
    c.added && '72px',
    '52px', '26px', '26px',
  ].filter(Boolean).join(' ');
}

interface Props {
  playlistId: string;
  playlistName: string;
  /** Normal (editable) playlist. */
  normal: boolean;
  ids: TrackId[];
  order: number[];
  sort: SortState;
  onSort: (k: SortKey, shift?: boolean) => void;
  cols: TableCols;
  /** Row height in CSS px (device-pixel snapped, see lib/theme.ts). */
  rowH: number;
  query: string;
  /** «Подсветка» mode: base indices matching the filter text (rows are not hidden); null otherwise. */
  hits?: Set<number> | null;
  onClearFilter: () => void;
  onOpenLibrary: () => void;
  /** Filter text in both filter modes + hidden columns (filterWhy.ts mask): rows that match only through a hidden column say so. */
  matchQuery?: string;
  hiddenCols?: number;
  /** Selection count + duration for the header (PlaylistView). */
  summary?: SelSummary;
  /** The list scrolled past its first rows (true) / back to the top (false) — the playlist header folds to one line. `initial`: the state on mount. */
  onCompact?: (compact: boolean, initial: boolean) => void;
}

/** Scroll offsets (below the sticky column header) where the playlist header folds / unfolds. */
const COMPACT_AT = 48, EXPAND_AT = 4;
/** «Курсор следует за воспроизведением» leaves the list alone this long after the user scrolled / clicked / typed in it. */
const FOLLOW_QUIET_MS = 10_000;

/** Preserve the exact bottom offset so even the last row stays fully visible. */
function alignToRow(offset: number, rowH: number, el: HTMLElement) {
  const bottom = el.scrollHeight - el.clientHeight;
  return offset >= bottom - 1 ? bottom : Math.round(offset / rowH) * rowH;
}

export const TrackTable = memo(function TrackTable(p: Props) {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const { order, ids, rowH } = p;
  const headH = headHeight();
  const reorderable = p.normal && !p.query && !p.sort.key;
  const libraryEmpty = useLibraryIsEmpty();
  // Tracks are known but none is playable (their files are gone): the auto playlists are empty for THAT reason.
  const onlyMissing = useLibrary((s) => !p.normal && s.loaded && s.allIds.length === 0 && s.tracks.size > 0 && hasLocalTrack(s.tracks));
  const widths = useSettings((s) => s.colWidths) as ColWidths;
  // Same track several times in the playlist → rows need their occurrence number (see rows.tsx `playingOcc`).
  const dups = useMemo(() => dupInfo(ids), [ids]);

  const v = useVirtualizer({
    count: order.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowH,
    overscan: 4,
    scrollMargin: headH,
    scrollPaddingStart: headH,
    initialOffset: () => useSettings.getState().scroll[p.playlistId] ?? 0,
  });
  useEffect(() => { v.measure(); }, [rowH, headH, v]);
  // A centred jump should leave a whole first row under the sticky header.
  const centerRow = useCallback((i: number, behavior: 'auto' | 'smooth' = 'auto') => {
    const target = v.getOffsetForIndex(i, 'center'), el = scrollRef.current;
    if (target && el) v.scrollToOffset(alignToRow(target[0], rowH, el), { behavior });
  }, [v, rowH]);

  const glideFrom = useRef<number[] | null>(null);
  const { sel, controller, handlers } = useTrackList({
    base: ids, order, sourceId: p.playlistId, sourceName: p.playlistName,
    fromPlaylistId: p.normal ? p.playlistId : undefined,
    containerRef: scrollRef,
    scrollToIndex: (i) => v.scrollToIndex(i, { align: 'auto' }),
    pageSize: () => Math.floor(((scrollRef.current?.clientHeight ?? 400) - headH) / rowH),
    // Alt+↑ / Alt+↓: the keyboard twin of drag-to-reorder (same rule: a normal playlist in its own order).
    onMoveSelected: reorderable ? (keys, dir) => {
      const pl = usePlaylists.getState().byId(p.playlistId); if (!pl || pl.kind !== 'normal' || !keys.length) return;
      const first = keys[0], last = keys[keys.length - 1];
      const res = moveIndices(pl.trackIds, keys, dir < 0 ? first - 1 : last + 2);
      if ((dir < 0 && first === 0) || sameList(res.list, pl.trackIds)) return;
      controller.setPending(res.indices);
      glideFrom.current = res.from;
      void usePlaylists.getState().edit(pl.id, res.list, t('playlist.table.moveIn', { name: pl.name }));
      v.scrollToIndex(dir < 0 ? res.indices[0] : res.indices[res.indices.length - 1], { align: 'auto' });
    } : undefined,
  });

  useMiddleAutoscroll(scrollRef);

  // ---- position memory: scroll + cursor track, restored on mount, saved when idle ----
  useLayoutEffect(() => {
    const el = scrollRef.current; const s = useSettings.getState();
    const saved = s.scroll[p.playlistId];
    if (el && saved) el.scrollTop = alignToRow(saved, rowH, el);
    const c = s.cursor[p.playlistId];
    if (c) {
      const k = ids[c.i] === c.id ? c.i : ids.indexOf(c.id);
      const i = k < 0 ? -1 : order.indexOf(k);
      if (i >= 0) controller.selectIndex(i);
    }
    // Boot: the session came back with a track from this very playlist, but the saved offset (where the list was
    // left) does not show it → bring its row to the middle, once. Quietly: no flash, no selection or focus change.
    // Only when this playlist is what is being played — a list the user was merely browsing stays where it was.
    if (el && bootReveal) {
      bootReveal = false;
      const ps = usePlayer.getState();
      if (ps.trackId != null && ps.trackId === restoredTrackId() && ps.context?.sourceId === p.playlistId) {
        const occ = dups ? playingOcc(ps, ps.trackId, p.playlistId) : 0;
        let i = occ > 0 ? order.findIndex((k) => ids[k] === ps.trackId && dups!.occ[k] === occ) : -1;
        if (i < 0) i = order.findIndex((k) => ids[k] === ps.trackId);
        const top = headH + i * rowH, view = el.clientHeight;
        if (i >= 0 && view > headH + rowH && (top < el.scrollTop + headH || top + rowH > el.scrollTop + view)) {
          const offset = top - headH - (view - headH - rowH) / 2;
          el.scrollTop = Math.max(0, alignToRow(offset, rowH, el));
        }
      }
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
  // A layout effect: its cleanup runs while the table is still in the document, so the offset it saves on unmount
  // is the real one. The tracked `top` alone lags behind: a `scroll` event is only dispatched with the next
  // rendered frame (rarely while the window is hidden), so a scroll + playlist switch within one frame used to
  // save the offset from before that scroll (e.g. the boot reveal's, which then came back on the next visit).
  useLayoutEffect(() => {
    const el = scrollRef.current; if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    // Track the offset ourselves as a fallback: a detached element (or one hidden with display:none) reads 0.
    let top = el.scrollTop;
    const save = () => {
      t = undefined;
      if (useUi.getState().filter[p.playlistId]) return; // a filtered offset is meaningless for the full list
      const s = useSettings.getState(); const y = Math.round(top);
      if ((s.scroll[p.playlistId] ?? 0) !== y) s.set({ scroll: { ...s.scroll, [p.playlistId]: y } });
    };
    const onScroll = () => { top = el.scrollTop; clearTimeout(t); t = setTimeout(save, 180); };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      const live = el.isConnected && el.clientHeight > 0 ? el.scrollTop : top;
      const moved = Math.round(live) !== Math.round(top); // scrolled, but the event has not been dispatched yet
      top = live;
      if (t || moved) { clearTimeout(t); save(); }
    };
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

  // ---- selection summary for the header: count + duration, coalesced to one sum per task ----
  const { summary } = p;
  useEffect(() => {
    if (!summary) return;
    let queued = false;
    const update = () => {
      queued = false;
      const keys = sel.list(), base = idsRef.current;
      let secs = 0;
      if (keys.length > 1) for (const k of keys) secs += getTrack(base[k])?.duration ?? 0;
      summary.set(keys.length, Math.round(secs));
    };
    const off = sel.subscribeAny(() => { if (!queued) { queued = true; queueMicrotask(update); } });
    update();
    return () => { off(); summary.set(0, 0); };
  }, [sel, summary, ids]);

  // ---- «Курсор следует за воспроизведением» (settings.followPlayback) ----
  const follow = useSettings((s) => s.followPlayback);
  const orderRef = useRef(order); orderRef.current = order;
  const userAt = useRef(0);
  useEffect(() => {
    const el = scrollRef.current; if (!el) return;
    const mark = () => { userAt.current = Date.now(); };
    el.addEventListener('wheel', mark, { passive: true });
    el.addEventListener('pointerdown', mark, { passive: true });
    el.addEventListener('keydown', mark);
    return () => { el.removeEventListener('wheel', mark); el.removeEventListener('pointerdown', mark); el.removeEventListener('keydown', mark); };
  }, []);
  useEffect(() => {
    if (!follow) return;
    return usePlayer.subscribe((s, prev) => {
      if (s.trackId == null || s.trackId === prev.trackId || s.context?.sourceId !== p.playlistId) return;
      if (Date.now() - userAt.current < FOLLOW_QUIET_MS) return;
      const u = useUi.getState(); if (u.menu || u.modal) return;
      const o = orderRef.current, base = idsRef.current, id = s.trackId;
      const occ = dups ? playingOcc(s, id, p.playlistId) : 0;
      let i = occ > 0 ? o.findIndex((k) => base[k] === id && dups!.occ[k] === occ) : -1;
      if (i < 0) i = o.findIndex((k) => base[k] === id);
      if (i < 0) return;
      // The cursor moves along; a multi-row selection the user made stays as it is.
      if (sel.size <= 1) controller.selectIndex(i);
      const el = scrollRef.current; if (!el) return;
      const top = headH + i * rowH;
      if (top >= el.scrollTop + headH && top + rowH <= el.scrollTop + el.clientHeight) return; // already in view
      centerRow(i, motionOn() ? 'smooth' : 'auto');
    });
  }, [follow, p.playlistId, dups, sel, controller, centerRow, headH, rowH]);

  // ---- the playlist header folds to one line once the list is scrolled (two sentinels, no scroll handler) ----
  const foldRef = useRef<HTMLDivElement>(null), unfoldRef = useRef<HTMLDivElement>(null);
  const { onCompact } = p;
  const onCompactRef = useRef(onCompact); onCompactRef.current = onCompact;
  const hasCompact = !!onCompact;
  useEffect(() => {
    const root = scrollRef.current, fold = foldRef.current, unfold = unfoldRef.current;
    if (!hasCompact || !root || !fold || !unfold) return;
    let compact: boolean | null = null;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const top = e.rootBounds?.top ?? 0;
        // folded: the fold line went up out of view; unfolded: the top line is back in view
        const next = e.target === fold ? (!e.isIntersecting && e.boundingClientRect.top < top ? true : null) : (e.isIntersecting ? false : null);
        if (next === null || next === compact) continue;
        const initial = compact === null;
        compact = next;
        onCompactRef.current?.(next, initial);
      }
    }, { root, rootMargin: `-${headH}px 0px 0px 0px` });
    io.observe(fold); io.observe(unfold);
    return () => io.disconnect();
  }, [hasCompact, headH]);

  // ---- filter: new text → top of the results; cleared → cursor row centred ----
  const prevQuery = useRef(p.query);
  useLayoutEffect(() => {
    const was = prevQuery.current; prevQuery.current = p.query;
    if (was === p.query) return;
    const i = !p.query ? controller.cursorIndex() : -1;
    if (i >= 0) centerRow(i);
    else if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [p.query, controller, centerRow]);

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
    centerRow(idx);
    flashRow(bodyRef.current, idx);
    scrollRef.current?.focus({ preventScroll: true });
  }, [reveal, order, ids, query, onClearFilter, controller, centerRow, dups, p.playlistId]);

  // ---- after a reorder drop: visible rows glide from their old slots (FLIP on the `translate` property) ----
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
        void usePlaylists.getState().edit(pl.id, res.list, t('playlist.table.moveIn', { name: pl.name }));
        return;
      }
      // External drop: same rule as dropping on the sidebar — tracks already in the playlist are skipped.
      const have = new Set(pl.trackIds); const add = [...new Set(d.trackIds)].filter((x) => !have.has(x));
      if (!add.length) { toast(t('playlist.table.alreadyIn', { name: pl.name })); return; }
      const at = reorderable ? dropIndex(pt.y) : pl.trackIds.length;
      const start = Math.min(at, pl.trackIds.length);
      controller.setPending(add.map((_, j) => start + j));
      void usePlaylists.getState().edit(pl.id, insertAt(pl.trackIds, at, add), t('playlist.table.addTo', { name: pl.name }));
      const skipped = d.trackIds.length - add.length;
      toast(skipped ? t('playlist.table.addedSkipped', { n: add.length, name: pl.name, skipped }) : t('playlist.table.added', { n: add.length, name: pl.name }), { label: t('common.action.undo'), run: () => void undoPlaylistEdit() });
    },
  });

  const items = v.getVirtualItems();
  const cols = gridTemplate(p.cols, widths);
  const empty = order.length === 0;
  // Rows explain hits through hidden columns only while a filter is typed and something is hidden.
  const whyQ = p.hiddenCols && p.matchQuery?.trim() ? p.matchQuery : '';

  const grid = (
    <div className="tt-scroll" ref={scrollRef} tabIndex={0} data-dnd-scroll data-reorder={reorderable ? '' : undefined}
      role="grid" aria-label={t('playlist.table.gridLabel', { name: p.playlistName })} aria-rowcount={order.length + 1} aria-multiselectable
      style={{ ['--cols' as string]: cols, ['--row-h' as string]: `${rowH}px` }}
      onKeyDown={(e) => {
        // Esc in the table clears an active filter first (the global Esc only blurs).
        if (e.key === 'Escape' && (p.query || p.hits) && !e.ctrlKey && !e.altKey) { e.preventDefault(); p.onClearFilter(); }
        // … then a multi-row selection («Выделено 4 · Esc — снять» in the header): back to the cursor row.
        else if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && controller.collapseSelection()) { e.preventDefault(); e.stopPropagation(); }
        else handlers.onKeyDown(e); // Menu key / Shift+F10 → the row menu
      }}
      onPointerDown={handlers.onPointerDown} onMouseDown={handlers.onMouseDown} onClick={handlers.onClick}
      onDoubleClick={handlers.onDoubleClick} onContextMenu={handlers.onContextMenu}>
      <div className="tt-head" role="row" aria-rowindex={1} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); openColumnsMenu(e.clientX, e.clientY); }}>
        {p.cols.no && <HeadCell k="pos" label={t('playlist.table.colNo')} sort={p.sort} onSort={p.onSort} />}
        {p.cols.loved && <HeadCell k="loved" label="♥" sort={p.sort} onSort={p.onSort} />}
        <HeadCell k="artist" label={t('playlist.table.colArtist')} sort={p.sort} onSort={p.onSort} resize={<ColResizer col="artist" cols={p.cols} scrollRef={scrollRef} />} />
        <HeadCell k="title" label={t('playlist.table.colTitle')} sort={p.sort} onSort={p.onSort} resize={p.cols.album ? <ColResizer col="title" cols={p.cols} scrollRef={scrollRef} /> : undefined} />
        {p.cols.album && <HeadCell k="album" label={t('playlist.table.colAlbum')} sort={p.sort} onSort={p.onSort} />}
        {p.cols.year && <HeadCell k="year" label={t('playlist.table.colYear')} right sort={p.sort} onSort={p.onSort} />}
        {p.cols.format && <HeadCell k="format" label={t('playlist.table.colFormat')} sort={p.sort} onSort={p.onSort} />}
        {p.cols.plays && <HeadCell k="plays" label={t('playlist.table.colPlays')} right sort={p.sort} onSort={p.onSort} />}
        {p.cols.added && <HeadCell k="added" label={t('playlist.table.colAdded')} right sort={p.sort} onSort={p.onSort} />}
        <HeadCell k="dur" label={t('playlist.table.colTime')} right sort={p.sort} onSort={p.onSort} />
        <span aria-hidden /><span aria-hidden />
      </div>
      {hasCompact && <>
        <div className="tt-sentinel" ref={unfoldRef} aria-hidden style={{ top: headH + EXPAND_AT }} />
        <div className="tt-sentinel" ref={foldRef} aria-hidden style={{ top: headH + COMPACT_AT }} />
      </>}
      {empty ? (
        libraryEmpty && !query ? <LibraryEmpty /> : (
          <div className="tt-empty">
            {ids.length && query ? (
              <>
                <div className="tt-empty-t">{t('playlist.table.notFound')}</div>
                <div className="tt-empty-s">{t('playlist.table.notFoundText', { query })}</div>
                <button className="btn btn-sm tt-empty-b" onClick={onClearFilter}>{t('playlist.table.resetFilter')}</button>
              </>
            ) : (
              <>
                <div className="tt-empty-t">{onlyMissing ? t('playlist.table.filesMissing') : t('playlist.table.emptyTitle')}</div>
                <div className="tt-empty-s">{onlyMissing
                  ? t('playlist.table.onlyMissingText')
                  : p.normal ? t('playlist.table.emptyNormalText') : t('playlist.table.emptySmartText')}</div>
                {onlyMissing ? (
                  <div className="lib-empty-actions">
                    <button className="btn btn-sm tt-empty-b" onClick={() => runCommand('library.rescan')}>{t('playlist.table.refreshLibrary')}</button>
                    <button className="btn btn-sm tt-empty-b" onClick={() => runCommand('library.missing')}>{t('playlist.table.missingFiles')}</button>
                  </div>
                ) : <button className="btn btn-sm tt-empty-b" onClick={p.onOpenLibrary}>{t('playlist.table.openLibrary')}</button>}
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
                showNo={p.cols.no} showLoved={p.cols.loved} showAlbum={p.cols.album} showYear={p.cols.year}
                showFormat={p.cols.format} showPlays={p.cols.plays} showAdded={p.cols.added}
                src={p.playlistId} dup={dups ? dups.occ[k] : 0} dupN={dups ? dups.cnt[k] : 1} hit={p.hits ? p.hits.has(k) : false}
                mq={whyQ} hidden={whyQ ? p.hiddenCols : 0} />
            );
          })}
          <div className="tt-line" ref={lineRef} />
        </div>
      )}
    </div>
  );
  return <div className="tt-frame">{grid}</div>;
});

/** Right-click on the table header: show / hide the optional columns (same switches as «Оформление» → Список треков). */
function openColumnsMenu(x: number, y: number) {
  const st = useSettings.getState(), c = st.columns;
  const flip = (k: keyof typeof c) => () => { const cur = useSettings.getState(); cur.set({ columns: { ...cur.columns, [k]: !cur.columns[k] } }); };
  // a column that is on but does not fit the list says so (it is not on screen)
  const fit = useColumnFit.getState();
  const name = (k: 'album' | 'year', label: string) => (c[k] && !fit[k] ? `${label} — ${t('playlist.table.autoHidden')}` : label);
  useUi.setState({ menu: { kind: 'custom', x, y, title: t('playlist.table.columnsMenu'), items: [
    { label: t('playlist.table.colNo'), mark: c.no ? '✓' : undefined, run: flip('no') },
    { label: t('playlist.table.colLoved'), mark: c.loved ? '✓' : undefined, run: flip('loved') },
    { label: name('album', t('playlist.table.colAlbum')), mark: c.album ? '✓' : undefined, run: flip('album') },
    { label: name('year', t('playlist.table.colYear')), mark: c.year ? '✓' : undefined, run: flip('year') },
    { label: t('playlist.table.colFormat'), mark: c.format ? '✓' : undefined, run: flip('format') },
    { label: t('playlist.table.colPlays'), mark: c.plays ? '✓' : undefined, run: flip('plays') },
    { label: t('playlist.table.colAdded'), mark: c.added ? '✓' : undefined, run: flip('added') },
    { t: 'sep' },
    { label: t('playlist.table.resetWidths'), disabled: !Object.keys(st.colWidths).length, run: () => useSettings.getState().set({ colWidths: {} }) },
  ] } });
}

function HeadCell({ k, label, right, sort, onSort, resize }: { k: SortKey; label: string; right?: boolean; sort: SortState; onSort: (k: SortKey, shift?: boolean) => void; resize?: ReactNode }) {
  const t = useT();
  const on = sort.key === k;
  const sub = !on && sort.then?.key === k;
  const dir = on ? sort.dir : sub ? sort.then!.dir : 0;
  const ariaSort = on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none';
  const text = k === 'artist' || k === 'title' || k === 'album';
  const btn = (
    // The grid child carries the columnheader role: the wrapper for text columns, the button itself otherwise.
    <button className={'tt-h' + (on ? ' on' : sub ? ' on sub' : '') + (right ? ' r' : '')} onClick={(e) => onSort(k, e.shiftKey)} tabIndex={-1}
      role={text ? undefined : 'columnheader'} aria-sort={text ? undefined : ariaSort}
      title={on ? (sort.dir === 1 ? t('playlist.table.sortAsc') : t('playlist.table.sortDesc')) : t('playlist.table.sortByShift')}>
      <span className="tt-hl">{label}</span>{(on || sub) && <span className="tt-arrow" aria-hidden>{dir === 1 ? '↑' : '↓'}{sub ? '²' : ''}</span>}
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
  const t = useT();
  const drag = useRef<{ x: number; w: number; max: number; cur: number } | null>(null);
  const saved = (): ColWidths => ({ ...(useSettings.getState().colWidths as ColWidths) });
  return (
    <span className="tt-rs" role="separator" aria-orientation="vertical" title={t('playlist.table.resize')}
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
