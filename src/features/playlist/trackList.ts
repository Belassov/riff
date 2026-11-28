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
import { playNext, playTracks, removeFromPlaylist, toggleQueue } from '@/actions';
import { beginTrackDrag } from '@/lib/dnd';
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
}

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
        if (h.act === 'queue') { if (e.ctrlKey || e.metaKey) void playNext([base[k]]); else void toggleQueue(base[k]); return; }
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
        const h = hit(cur().containerRef.current, e.target); if (!h) return;
        e.preventDefault();
        ensureSelected(h.i);
        focus();
        openMenu(e.clientX, e.clientY);
      },
    };
    return { controller, handlers };
  }, [sel]);

  useEffect(() => {
    active = api.controller;
    return () => { if (active === api.controller) active = null; };
  }, [api]);

  return { sel, controller: api.controller, handlers: api.handlers };
}
