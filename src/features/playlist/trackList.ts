/**
 * Shared interaction controller for track lists (playlist table + album page):
 * selection (click / Ctrl / Shift / keyboard), play, queue, menus and drag start.
 *
 * Rows are plain memo components; all their events are delegated to the list container
 * (`data-i` = visible index on the row, `data-act` on row buttons), so rows need no callback props.
 * The mounted list registers itself as the "active list" — keyboard commands in commands.ts act on it.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import type { PlaylistId, TrackId } from '@/api/types';
import { playNext, playTracks, removeFromPlaylist, toggleLoved, toggleQueue } from '@/actions';
import { beginTrackDrag } from '@/lib/dnd';
import type { SortKey, SortState } from '@/lib/search';
import { useUi } from '@/store/ui';
import { rangeKeys, remapKeys, Selection } from './selection';

export interface TrackListOptions {
  /** List contents (duplicates allowed). Keys used everywhere are indices into this array. */
  base: TrackId[];
  /** Visible rows: indices into base (filtered/sorted). */
  order: number[];
  sourceId: string;
  sourceName: string;
  /** Set for normal playlists → enables Delete / «Убрать из» (indices are sent with menus/drags). */
  fromPlaylistId?: PlaylistId;
  containerRef: RefObject<HTMLElement | null>;
  scrollToIndex: (i: number) => void;
  /** Rows per page for PageUp/PageDown. */
  pageSize: () => number;
  /** Set while the list can be reordered (normal playlist, unsorted, unfiltered): move the rows with these keys one step. */
  onMoveSelected?: (keys: number[], dir: 1 | -1) => void;
}

export interface ListController {
  el(): HTMLElement | null;
  selectAll(): void;
  move(delta: number, extend: boolean): void;
  moveEdge(end: boolean, extend: boolean): void;
  page(dir: 1 | -1, extend: boolean): void;
  playCursor(): void;
  canRemove(): boolean;
  removeSelected(): void;
  hasRows(): boolean;
  /** Select one row by visible index and make it the cursor. */
  selectIndex(i: number): void;
  /** Selection to apply after the next base change (e.g. after a reorder). */
  setPending(keys: number[]): void;
  /** Visible index of the cursor row, -1 when none / hidden. */
  cursorIndex(): number;
  /** Select the row at visible index `i` and scroll it into view (F3 / find next). */
  reveal(i: number): void;
  /** Open the tracks menu at the cursor row (Menu key / Shift+F10). False when there is no row to open it for. */
  menuAtCursor(): boolean;
  /** Keyboard reorder (Alt+↑ / Alt+↓): possible right now? */
  canMove(): boolean;
  moveSelected(dir: 1 | -1): void;
  /** Track ids of the selected rows, in visible order (Q / Shift+Q / Ctrl+C). */
  selectedIds(): TrackId[];
  /** Esc with several rows selected: keep only the cursor row. False when there was nothing to drop. */
  collapseSelection(): boolean;
}

/** «Find next / previous match» of the mounted playlist pane (F3 / Shift+F3); null when no pane is mounted. */
export const finder: { current: ((dir: 1 | -1) => void) | null } = { current: null };

/**
 * Column sort of the mounted playlist pane, for the palette commands: `key` cycles that column like a header
 * click (↑ → ↓ → off), null switches sorting off. Returns the resulting sort; null when no pane is mounted.
 */
export const sorter: { current: ((key: SortKey | null) => SortState) | null } = { current: null };

// ---- reveal (search jump / go to playing): one-shot requests from useUi().reveal ----
let handledRevealAt = 0;
type Reveal = { trackId: TrackId; at: number } | null;
/** True while a reveal request is fresh and no list has handled it yet. */
export const revealPending = (r: Reveal): r is NonNullable<Reveal> => !!r && r.at > handledRevealAt && Date.now() - r.at < 3000;
/** Mark a reveal request consumed (module-level, so a remount after navigation still handles it once). */
export const markRevealHandled = (r: NonNullable<Reveal>) => { handledRevealAt = Math.max(handledRevealAt, r.at); };
/** Flash the row with visible index `i` inside `container` once it is rendered (virtualized lists render a frame later). */
export function flashRow(container: HTMLElement | null, i: number) {
  let n = 0;
  const run = () => {
    const row = container?.querySelector<HTMLElement>(`[data-i="${i}"]`);
    if (!row) { if (++n < 10) requestAnimationFrame(run); return; }
    row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
    row.addEventListener('animationend', () => row.classList.remove('flash'), { once: true });
  };
  requestAnimationFrame(() => requestAnimationFrame(run));
}

let active: ListController | null = null;
export const getActiveList = () => active;
/** Keyboard goes to the list when focus is inside it, or nowhere in particular (body). */
export function listHasFocus(): boolean {
  const el = active?.el(); if (!el) return false;
  const a = document.activeElement;
  return !a || a === document.body || el.contains(a);
}
/** Stricter: the keyboard focus is inside the list itself (Q / Ctrl+C must not act on a list the user is not in). */
export function listFocusedStrict(): boolean {
  const el = active?.el(), a = document.activeElement;
  return !!el && !!a && a !== document.body && el.contains(a);
}

interface Hit { i: number; act?: string; btn?: HTMLElement }
function hit(container: HTMLElement | null, target: EventTarget | null): Hit | null {
  if (!container || !(target instanceof Element)) return null;
  const row = target.closest('[data-i]') as HTMLElement | null;
  if (!row || !container.contains(row)) return null;
  const btn = target.closest('[data-act]') as HTMLElement | null;
  return { i: Number(row.dataset.i), act: btn?.dataset.act, btn: btn ?? undefined };
}

export function useTrackList(opts: TrackListOptions) {
  const sel = useMemo(() => new Selection(), []);
  const o = useRef(opts);
  useLayoutEffect(() => { o.current = opts; });
  const pending = useRef<number[] | null>(null);

  // Keep the selection valid when the list changes: base change → indices shift → the queued
  // selection (reorder / insert / delete) or the old one carried over by track id (undo, drops,
  // library refresh); filter/sort change → drop now-hidden rows.
  const prevBase = useRef(opts.base);
  useLayoutEffect(() => {
    if (prevBase.current !== opts.base) {
      const old = prevBase.current; prevBase.current = opts.base;
      if (pending.current) { const p = pending.current; pending.current = null; sel.set(p); sel.anchorKey = p[0] ?? -1; sel.cursorKey = p[p.length - 1] ?? -1; }
      else if (sel.size || sel.cursorKey >= 0) {
        const one = (k: number) => (k < 0 ? -1 : remapKeys(old, opts.base, [k])[0] ?? -1);
        const anchor = one(sel.anchorKey), cursor = one(sel.cursorKey);
        sel.set(remapKeys(old, opts.base, sel.list()));
        sel.anchorKey = anchor; sel.cursorKey = cursor;
      }
      return;
    }
    if (sel.size) {
      const vis = new Set(opts.order);
      const keep = sel.list().filter((k) => vis.has(k));
      if (keep.length !== sel.size) sel.set(keep);
    }
  }, [opts.base, opts.order, sel]);

  const api = useMemo(() => {
    const cur = () => o.current;
    const idsOf = (keys: number[]) => keys.map((k) => cur().base[k]);
    const selectedKeys = () => sel.list(cur().order);
    const posOf = (k: number) => (k < 0 ? -1 : cur().order.indexOf(k));

    const openMenu = (x: number, y: number) => {
      const keys = selectedKeys(); if (!keys.length) return;
      const from = cur().fromPlaylistId;
      useUi.setState({ menu: { kind: 'tracks', x, y, trackIds: idsOf(keys), fromPlaylistId: from, fromIndices: from ? keys : undefined } });
    };
    const ensureSelected = (i: number) => {
      const k = cur().order[i]; if (k === undefined) return;
      if (!sel.has(k)) sel.set([k]);
      sel.anchorKey = sel.cursorKey = k;
    };
    const play = (i: number) => {
      const { order, base, sourceId, sourceName } = cur();
      if (i < 0 || i >= order.length) return;
      void playTracks(order.map((k) => base[k]), i, sourceId, sourceName);
    };
    const focus = () => cur().containerRef.current?.focus({ preventScroll: true });

    const moveTo = (next: number, extend: boolean) => {
      const { order } = cur(); if (!order.length) return;
      next = Math.max(0, Math.min(order.length - 1, next));
      const k = order[next];
      if (extend) {
        let a = posOf(sel.anchorKey); if (a < 0) { a = Math.max(0, posOf(sel.cursorKey)); sel.anchorKey = order[a]; }
        sel.set(rangeKeys(order, a, next));
      } else { sel.set([k]); sel.anchorKey = k; }
      sel.cursorKey = k;
      cur().scrollToIndex(next);
    };

    /** Open the tracks menu next to the cursor row (keyboard). False when there is nothing to open it for. */
    const menuAtCursor = () => {
      const { order } = cur();
      let i = posOf(sel.cursorKey);
      if (i < 0) { const keys = selectedKeys(); i = keys.length ? posOf(keys[0]) : -1; }
      if (i < 0 || i >= order.length) return false;
      ensureSelected(i);
      cur().scrollToIndex(i);
      const box = cur().containerRef.current?.getBoundingClientRect();
      const row = cur().containerRef.current?.querySelector(`[data-i="${i}"]`)?.getBoundingClientRect();
      // (a virtualized row scrolled into view this very moment is not rendered yet → the list's own corner)
      const x = Math.round((row?.left ?? box?.left ?? 0) + 48), y = Math.round(row ? row.bottom - 4 : (box?.top ?? 0) + 48);
      openMenu(x, y);
      return true;
    };

    const controller: ListController = {
      el: () => cur().containerRef.current,
      selectAll: () => { const { order } = cur(); sel.set(order); if (order.length) { sel.anchorKey = order[0]; sel.cursorKey = order[order.length - 1]; } },
      move: (delta, extend) => {
        const c = posOf(sel.cursorKey);
        moveTo(c < 0 ? (delta > 0 ? 0 : cur().order.length - 1) : c + delta, extend);
      },
      moveEdge: (end, extend) => moveTo(end ? cur().order.length - 1 : 0, extend),
      page: (dir, extend) => { const c = Math.max(0, posOf(sel.cursorKey)); moveTo(c + dir * Math.max(1, cur().pageSize() - 1), extend); },
      playCursor: () => {
        let i = posOf(sel.cursorKey);
        if (i < 0) { const keys = selectedKeys(); i = keys.length ? posOf(keys[0]) : -1; }
        play(i);
      },
      canRemove: () => !!cur().fromPlaylistId && sel.size > 0,
      removeSelected: () => {
        const { fromPlaylistId } = cur(); if (!fromPlaylistId || !sel.size) return;
        const keys = sel.list(); const first = keys[0];
        // After removal, select the row that slides into the first removed position.
        const next = Math.min(first, cur().base.length - keys.length - 1);
        pending.current = next >= 0 ? [next] : null;
        void removeFromPlaylist(fromPlaylistId, keys);
      },
      hasRows: () => cur().order.length > 0,
      selectIndex: (i) => { const k = cur().order[i]; if (k === undefined) return; sel.set([k]); sel.anchorKey = sel.cursorKey = k; },
      setPending: (keys) => { pending.current = keys; },
      cursorIndex: () => posOf(sel.cursorKey),
      reveal: (i) => { const k = cur().order[i]; if (k === undefined) return; sel.set([k]); sel.anchorKey = sel.cursorKey = k; cur().scrollToIndex(i); },
      menuAtCursor,
      canMove: () => !!cur().onMoveSelected && sel.size > 0,
      moveSelected: (dir) => { if (sel.size) cur().onMoveSelected?.(sel.list(), dir); },
      selectedIds: () => idsOf(selectedKeys()),
      collapseSelection: () => {
        if (sel.size < 2) return false;
        const k = sel.cursorKey;
        sel.set(k >= 0 && sel.has(k) ? [k] : []);
        sel.anchorKey = k;
        return true;
      },
    };

    const handlers = {
      onMouseDown: (e: React.MouseEvent) => {
        // Keep focus on the list (row buttons must not steal it), but let inputs work.
        if (e.button === 0 && (e.target as Element).closest('button')) e.preventDefault();
      },
      onPointerDown: (e: React.PointerEvent) => {
        if (e.button !== 0) return;
        const h = hit(cur().containerRef.current, e.target);
        focus();
        if (!h || h.act) return;
        if (e.shiftKey || e.ctrlKey || e.metaKey) return;
        const k = cur().order[h.i];
        if (!sel.has(k)) { sel.set([k]); sel.anchorKey = sel.cursorKey = k; }
        beginTrackDrag(e, () => {
          const keys = selectedKeys(); if (!keys.length) return null;
          const from = cur().fromPlaylistId;
          return { trackIds: idsOf(keys), fromPlaylistId: from, fromIndices: from ? keys : undefined };
        });
      },
      onClick: (e: React.MouseEvent) => {
        const h = hit(cur().containerRef.current, e.target); if (!h) return;
        const { order, base } = cur(); const k = order[h.i]; if (k === undefined) return;
        // «+»: toggle in queue; Ctrl+click = play next (front of the queue).
        if (h.act === 'queue') {
          const seen = h.btn?.dataset.queueThrough;
          if (e.ctrlKey || e.metaKey) void playNext([base[k]]);
          else void toggleQueue(base[k], seen === undefined ? null : Number(seen));
          return;
        }
        if (h.act === 'love') {
          if (base[k] >= 0) void toggleLoved(base[k]);
          return;
        }
        if (h.act === 'more') {
          ensureSelected(h.i);
          const r = h.btn!.getBoundingClientRect();
          openMenu(Math.round(r.right - 250), Math.round(r.bottom + 4));
          return;
        }
        if (e.shiftKey) {
          let a = posOf(sel.anchorKey); if (a < 0) { a = h.i; sel.anchorKey = k; }
          const range = rangeKeys(order, a, h.i);
          sel.set(e.ctrlKey || e.metaKey ? [...sel.list(), ...range] : range);
          sel.cursorKey = k;
        } else if (e.ctrlKey || e.metaKey) {
          sel.toggle(k); sel.anchorKey = sel.cursorKey = k;
        } else { sel.set([k]); sel.anchorKey = sel.cursorKey = k; }
      },
      onDoubleClick: (e: React.MouseEvent) => {
        const h = hit(cur().containerRef.current, e.target); if (!h || h.act) return;
        if (e.shiftKey || e.ctrlKey || e.metaKey) return;
        play(h.i);
      },
      onContextMenu: (e: React.MouseEvent) => {
        const h = hit(cur().containerRef.current, e.target);
        // Menu key / Shift+F10: the event comes from the focused list itself, not from a row → the cursor row's menu.
        if (!h) { if (e.target === e.currentTarget && menuAtCursor()) e.preventDefault(); return; }
        e.preventDefault();
        ensureSelected(h.i);
        focus();
        openMenu(e.clientX, e.clientY);
      },
      /** Menu key / Shift+F10 (some keyboards / drivers send no `contextmenu` for them). */
      onKeyDown: (e: React.KeyboardEvent) => {
        if ((e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) && !e.ctrlKey && !e.altKey && menuAtCursor()) { e.preventDefault(); e.stopPropagation(); }
      },
    };
    return { controller, handlers };
  }, [sel]);

  useEffect(() => {
    active = api.controller;
    return () => { if (active === api.controller) active = null; };
  }, [api]);

  // Keyboard navigation hides the hover outline (it would read as a second cursor); the mouse brings it back.
  useEffect(() => {
    const el = opts.containerRef.current; if (!el) return;
    const onKey = (e: KeyboardEvent) => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || e.key.startsWith('Page')) el.dataset.kb = ''; };
    const onMove = () => { if (el.dataset.kb !== undefined) delete el.dataset.kb; };
    el.addEventListener('keydown', onKey); el.addEventListener('pointermove', onMove, { passive: true });
    return () => { el.removeEventListener('keydown', onKey); el.removeEventListener('pointermove', onMove); };
  }, [opts.containerRef]);

  return { sel, controller: api.controller, handlers: api.handlers };
}
