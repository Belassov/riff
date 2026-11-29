/**
 * Pointer-events drag & drop + middle-button autoscroll.
 *
 * Why not HTML5 DnD: Tauri's native file-drop handler swallows HTML5 drag events on Windows,
 * so everything in-window is done with pointer events and `document.elementFromPoint`.
 *
 * ── Source ────────────────────────────────────────────────────────────────────────────────
 *   <div onPointerDown={(e) => beginTrackDrag(e, { trackIds, fromPlaylistId, fromIndices })}>
 * Nothing happens until the pointer moves 4px (so click / double-click keep working). Once the
 * drag starts a ghost label follows the cursor («3 трека» / «Artist — Title»), and the click that
 * the browser fires after the final pointerup is swallowed. Esc cancels.
 * The payload may be a function — it is evaluated when the drag actually starts (cheap clicks).
 * Generic: `beginDrag(e, payload, { label })` for any `DragPayload` (e.g. playlist reorder).
 *
 * ── Target ────────────────────────────────────────────────────────────────────────────────
 *   const ref = useRef<HTMLDivElement>(null);
 *   useDropTarget(ref, {
 *     accepts: (p) => p.kind === 'tracks',
 *     onOver: (p, pt) => { … draw insertion line … },   // every move while hovering
 *     onLeave: () => { … hide line … },
 *     onDrop: (p, pt) => addToPlaylist(id, p.trackIds),
 *   });
 * The innermost registered element under the cursor whose `accepts()` returns true wins
 * (so an item inside a list can refuse a payload and let the list handle it).
 * While hovered it carries the attribute `data-drop-over` — style highlight rings in CSS, no React state.
 *
 * ── Edge autoscroll ───────────────────────────────────────────────────────────────────────
 * Put `data-dnd-scroll` on any scroll container: while dragging near its top/bottom edge it
 * scrolls, and the current target's `onOver` is re-run so insertion markers stay correct.
 *
 * ── Middle-button autoscroll ──────────────────────────────────────────────────────────────
 *   useMiddleAutoscroll(scrollRef)  — browser-style: press wheel and move (hold mode), or click the
 * wheel once and move the mouse (sticky mode, any click / wheel / key ends it).
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { PlaylistId, TrackId } from '@/api/types';
import { getTrack } from '@/store/library';
import { tracksWord } from './format';
import { t } from '@/i18n';
import { motionOn } from './motion';

export type DragPayload =
  | { kind: 'tracks'; trackIds: TrackId[]; fromPlaylistId?: PlaylistId; fromIndices?: number[] }
  | { kind: 'playlist'; playlistId: PlaylistId };
export type TrackDragPayload = Extract<DragPayload, { kind: 'tracks' }>;

export interface DropPoint { x: number; y: number }

export interface DropTarget {
  accepts: (p: DragPayload) => boolean;
  onEnter?: (p: DragPayload, pt: DropPoint) => void;
  onOver?: (p: DragPayload, pt: DropPoint) => void;
  onLeave?: (p: DragPayload) => void;
  onDrop: (p: DragPayload, pt: DropPoint) => void;
}

interface PointerLike { clientX: number; clientY: number; button: number }

interface Session {
  payload: DragPayload | null;
  getPayload: () => DragPayload | null;
  label: (p: DragPayload) => string;
  x0: number; y0: number; x: number; y: number;
  started: boolean;
  ghost: HTMLDivElement | null;
  target: Element | null;
  raf: number;
  last: number;
  cleanup: () => void;
  onEnd?: (dropped: boolean) => void;
}

const THRESHOLD = 4;
const EDGE = 44;
const targets = new Map<Element, { current: DropTarget }>();
let session: Session | null = null;

let styleInjected = false;
function injectStyle() {
  if (styleInjected) return; styleInjected = true;
  const st = document.createElement('style');
  st.textContent = '.dnd-active,.dnd-active *{cursor:grabbing!important}';
  document.head.appendChild(st);
}

export const isDragging = () => !!session?.started;

function defaultLabel(p: DragPayload): string {
  if (p.kind === 'playlist') return t('app.dnd.playlist');
  if (p.trackIds.length === 1) { const t = getTrack(p.trackIds[0]); if (t) return `${t.artist} — ${t.title}`; }
  return tracksWord(p.trackIds.length);
}

function makeGhost(text: string): HTMLDivElement {
  const g = document.createElement('div');
  g.textContent = text;
  g.setAttribute('aria-hidden', 'true');
  Object.assign(g.style, {
    position: 'fixed', left: '0', top: '0', zIndex: '10000', pointerEvents: 'none', maxWidth: '320px',
    padding: '5px 10px', background: 'var(--tx)', color: 'var(--bg)', borderRadius: 'var(--r)',
    font: '600 12px/1.3 var(--fu)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
    boxShadow: '0 8px 24px rgba(0,0,0,.3)', willChange: 'transform',
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(g);
  // Lift: the ghost scales up a touch and its shadow deepens (independent `scale`, so moves stay on `transform`).
  if (motionOn()) g.animate(
    [{ opacity: 0, scale: '0.96', boxShadow: '0 2px 6px rgba(0,0,0,.2)' }, { opacity: 1, scale: '1.03', boxShadow: '0 12px 30px rgba(0,0,0,.35)' }],
    { duration: 140, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' },
  );
  return g;
}

function findTarget(x: number, y: number, p: DragPayload): Element | null {
  for (let n = document.elementFromPoint(x, y); n; n = n.parentElement) {
    const t = targets.get(n);
    if (t && t.current.accepts(p)) return n;
  }
  return null;
}

function findScroller(x: number, y: number): HTMLElement | null {
  const el = document.elementFromPoint(x, y);
  return el ? (el.closest('[data-dnd-scroll]') as HTMLElement | null) : null;
}

function updateTarget(s: Session) {
  const p = s.payload!; const pt = { x: s.x, y: s.y };
  const next = findTarget(s.x, s.y, p);
  if (next !== s.target) {
    if (s.target) { s.target.removeAttribute('data-drop-over'); targets.get(s.target)?.current.onLeave?.(p); }
    s.target = next;
    if (next) { next.setAttribute('data-drop-over', ''); targets.get(next)?.current.onEnter?.(p, pt); }
  }
  if (next) targets.get(next)?.current.onOver?.(p, pt);
}

function tick(now: number) {
  const s = session; if (!s || !s.started) return;
  const dt = Math.min(48, now - (s.last || now)); s.last = now;
  const sc = findScroller(s.x, s.y);
  if (sc) {
    const r = sc.getBoundingClientRect();
    let v = 0;
    if (s.y < r.top + EDGE) v = -(r.top + EDGE - s.y);
    else if (s.y > r.bottom - EDGE) v = s.y - (r.bottom - EDGE);
    if (v) {
      const before = sc.scrollTop;
      sc.scrollTop += Math.sign(v) * Math.min(EDGE, Math.abs(v)) * 0.6 * (dt / 16);
      if (sc.scrollTop !== before) updateTarget(s);
    }
  }
  s.raf = requestAnimationFrame(tick);
}

function swallowNextClick() {
  const stop = (e: Event) => { e.stopPropagation(); e.preventDefault(); };
  window.addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 0);
}

export interface DragOptions {
  /** Ghost text; defaults to «N треков» / «Artist — Title» / «Плейлист». */
  label?: string | ((p: DragPayload) => string);
  threshold?: number;
  onStart?: (p: DragPayload) => void;
  /** Called when the drag ends (dropped on an accepting target or not). Not called for plain clicks. */
  onEnd?: (dropped: boolean) => void;
}

/** Arm a drag from a pointerdown. Primary button only. Returns nothing; safe to call on every pointerdown. */
export function beginDrag(e: PointerLike, payload: DragPayload | (() => DragPayload | null), opts: DragOptions = {}) {
  if (e.button !== 0 || session) return;
  const threshold = opts.threshold ?? THRESHOLD;
  const label = typeof opts.label === 'function' ? opts.label : opts.label != null ? () => opts.label as string : defaultLabel;
  const s: Session = {
    payload: null, getPayload: typeof payload === 'function' ? payload : () => payload, label,
    x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, started: false, ghost: null, target: null, raf: 0, last: 0,
    cleanup: () => {}, onEnd: opts.onEnd,
  };
  const end = (drop: boolean) => {
    s.cleanup();
    if (!s.started) return;
    const t = s.target; const p = s.payload!;
    if (t) { t.removeAttribute('data-drop-over'); const cfg = targets.get(t)?.current; if (drop && cfg) cfg.onDrop(p, { x: s.x, y: s.y }); else cfg?.onLeave?.(p); }
    swallowNextClick();
    s.onEnd?.(drop && !!t);
  };
  const move = (ev: PointerEvent) => {
    s.x = ev.clientX; s.y = ev.clientY;
    if (!s.started) {
      if (Math.hypot(s.x - s.x0, s.y - s.y0) < threshold) return;
      const p = s.getPayload();
      if (!p) { s.cleanup(); return; }
      s.payload = p; s.started = true;
      s.ghost = makeGhost(s.label(p));
      injectStyle();
      document.documentElement.classList.add('dnd-active');
      opts.onStart?.(p);
      s.raf = requestAnimationFrame(tick);
    }
    s.ghost!.style.transform = `translate(${s.x + 14}px, ${s.y + 12}px)`;
    updateTarget(s);
  };
  const up = (ev: PointerEvent) => { s.x = ev.clientX; s.y = ev.clientY; if (s.started) updateTarget(s); end(true); };
  const cancel = () => end(false);
  const key = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && s.started) { ev.preventDefault(); ev.stopPropagation(); end(false); } };
  s.cleanup = () => {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('blur', cancel);
    cancelAnimationFrame(s.raf);
    s.ghost?.remove(); s.ghost = null;
    document.documentElement.classList.remove('dnd-active');
    if (session === s) session = null;
  };
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', key, true);
  window.addEventListener('blur', cancel);
  session = s;
}

/** Convenience for track rows / album cards. */
export function beginTrackDrag(e: PointerLike, payload: Omit<TrackDragPayload, 'kind'> | (() => Omit<TrackDragPayload, 'kind'> | null), opts?: DragOptions) {
  beginDrag(e, () => {
    const p = typeof payload === 'function' ? payload() : payload;
    return p && p.trackIds.length ? { kind: 'tracks', ...p } : null;
  }, opts);
}

/** Register `ref.current` as a drop target. The config may change every render (kept in a ref). */
export function useDropTarget(ref: RefObject<HTMLElement | null>, target: DropTarget) {
  const cfg = useRef(target);
  useLayoutEffect(() => { cfg.current = target; });
  useEffect(() => {
    const el = ref.current; if (!el) return;
    targets.set(el, cfg);
    return () => {
      targets.delete(el);
      if (session?.target === el) { el.removeAttribute('data-drop-over'); session.target = null; }
    };
  }, [ref]);
}

// ───────────────────────────── middle-button autoscroll ─────────────────────────────

function startMiddleScroll(el: HTMLElement, e: PointerEvent) {
  const x0 = e.clientX, y0 = e.clientY, t0 = performance.now();
  let y = y0, sticky = false, raf = 0, last = 0, acc = 0;
  const mark = document.createElement('div');
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = '↕';
  Object.assign(mark.style, {
    position: 'fixed', left: `${x0 - 13}px`, top: `${y0 - 13}px`, width: '26px', height: '26px', zIndex: '10000',
    borderRadius: '50%', border: '1px solid var(--line2)', background: 'var(--s1)', color: 'var(--tx)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', font: '600 13px/1 var(--font-mono)', pointerEvents: 'none',
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(mark);
  document.documentElement.style.cursor = 'ns-resize';
  const loop = (now: number) => {
    const dt = Math.min(48, now - (last || now)); last = now;
    const d = y - y0, a = Math.max(0, Math.abs(d) - 10);
    // half the old speed (Мико, 0.4.3: «уменьшить скорость в 2 раза»); fractions are kept, scrollTop rounds them away
    if (a) {
      acc += Math.sign(d) * Math.pow(a, 1.3) / 18 * (dt / 16);
      const step = Math.trunc(acc);
      if (step) { el.scrollTop += step; acc -= step; }
    }
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  const move = (ev: PointerEvent) => { y = ev.clientY; };
  const stop = () => {
    cancelAnimationFrame(raf); mark.remove(); document.documentElement.style.cursor = '';
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointerdown', down, true);
    window.removeEventListener('wheel', stop, true);
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('blur', stop);
  };
  const up = (ev: PointerEvent) => {
    if (ev.button !== 1 || sticky) return;
    if (performance.now() - t0 < 300 && Math.abs(y - y0) < 6) sticky = true; // click → sticky mode
    else stop();
  };
  const down = (ev: PointerEvent) => { if (!sticky) return; ev.preventDefault(); ev.stopPropagation(); swallowNextClick(); stop(); };
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointerdown', down, true);
  window.addEventListener('wheel', stop, true);
  window.addEventListener('keydown', stop, true);
  window.addEventListener('blur', stop);
}

/** Browser-style middle-mouse autoscroll for a scroll container. */
export function useMiddleAutoscroll(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const onDown = (e: PointerEvent) => { if (e.button !== 1) return; e.preventDefault(); startMiddleScroll(el, e); };
    const noNative = (e: MouseEvent) => { if (e.button === 1) e.preventDefault(); };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('mousedown', noNative);
    el.addEventListener('auxclick', noNative);
    return () => { el.removeEventListener('pointerdown', onDown); el.removeEventListener('mousedown', noNative); el.removeEventListener('auxclick', noNative); };
  }, [ref]);
}
