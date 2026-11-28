/**
 * Helpers for 60fps canvas widgets (waveform, spectrum, VU, time text).
 *  - `addTick(fn)`   one shared requestAnimationFrame loop; runs only while something is registered.
 *  - `palette()`     cached theme and cover accent colours from CSS variables.
 *  - `onThemeChange` notify idle canvases to redraw after a palette change.
 *  - `fitCanvas`     ResizeObserver → backing store sized with devicePixelRatio.
 */

// ---------------------------------------------------------------- ticker
// Capped at ≈ 60 Hz (AGENTS.md §3): the viz data comes at 60 Hz and nothing on screen gains from more, while on a
// 120–240 Hz display every extra frame costs a paint + composite (measured at 199 Hz: panel + pulse 40 → 17 % of a
// core, docs/audit/round6-perf.md ★3). A display frame where no callback runs draws nothing → no damage → the GPU
// idles. Pointer-driven redraws (waveform hover / scrub) opt into the full display rate while the pointer is busy.
type Tick = (now: number) => void;
export interface TickOptions {
  /** Run on every display frame while this returns true (hover / drag follow the pointer at the display rate). */
  fullRate?: () => boolean;
}
const ticks = new Map<Tick, TickOptions | undefined>();
export const TICK_CAP_MS = 1000 / 60;
/** A frame this close before the due time runs the capped callbacks (½ frame at 200 Hz): 120 / 144 / 200 Hz still average 60. */
const SLACK_MS = 2.5;
let raf = 0, due = 0;
function loop(now: number) {
  raf = 0;
  const capped = now >= due - SLACK_MS;
  if (capped) due = now - due > TICK_CAP_MS ? now + TICK_CAP_MS : due + TICK_CAP_MS; // late / first frame → restart the grid
  for (const [f, o] of ticks) if (capped || o?.fullRate?.()) f(now);
  if (ticks.size && !raf) raf = requestAnimationFrame(loop);
}
/** Register a per-frame callback (≈ 60 Hz, see above). Returns remove(). Safe to call remove() from inside the callback. */
export function addTick(fn: Tick, opts?: TickOptions): () => void {
  ticks.set(fn, opts);
  if (!raf) raf = requestAnimationFrame(loop);
  return () => { ticks.delete(fn); };
}
/** Number of active per-frame callbacks (debug / perf probes). */
export const activeTicks = () => ticks.size;

// ---------------------------------------------------------------- palette
export interface Palette {
  acc: string; accGfx: string; acc2: string; accFg: string; tx: string; mu: string; line: string; line2: string; s1: string; s3: string;
  vu1: string; vu2: string; vu3: string;
}
let cached: Palette | null = null;
const themeListeners = new Set<() => void>();

/** Cached until theme attributes change, a cover accent target changes, or its CSS transition settles. */
export function palette(): Palette {
  if (cached) return cached;
  const cs = getComputedStyle(document.documentElement);
  const v = (k: string) => cs.getPropertyValue(k).trim() || '#888';
  cached = {
    acc: v('--acc'), accGfx: v('--acc-gfx'), acc2: v('--acc2'), accFg: v('--acc-fg'), tx: v('--tx'), mu: v('--mu'), line: v('--line'), line2: v('--line2'),
    s1: v('--s1'), s3: v('--s3'), vu1: v('--vu1'), vu2: v('--vu2'), vu3: v('--vu3'),
  };
  return cached;
}

/** Called after a theme or cover accent update. */
export function onThemeChange(fn: () => void): () => void {
  themeListeners.add(fn);
  return () => { themeListeners.delete(fn); };
}

if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
  const root = document.documentElement;
  const invalidatePalette = () => { cached = null; for (const f of themeListeners) f(); };
  new MutationObserver(invalidatePalette)
    .observe(root, { attributes: true, attributeFilter: ['data-style', 'data-mode', 'data-accent'] });

  // A target change can snapshot the start of a CSS transition. Redraw with the settled colours,
  // including when motion is turned off mid-transition, without sampling CSS on every frame.
  const accentSettled = (e: TransitionEvent) => {
    if (e.target === root && (e.propertyName === '--acc' || e.propertyName === '--acc-fg' || e.propertyName === '--acc-gfx')) {
      invalidatePalette();
    }
  };
  root.addEventListener('transitionend', accentSettled);
  root.addEventListener('transitioncancel', accentSettled);
}

// ---------------------------------------------------------------- sizing
export interface CanvasSize { w: number; h: number; dpr: number }

/**
 * Keep `canvas` backing store = CSS size × devicePixelRatio. Calls `onResize` after every change
 * (the canvas is cleared by the resize, so redraw there). Returns disconnect().
 */
export function fitCanvas(canvas: HTMLCanvasElement, size: CanvasSize, onResize: () => void): () => void {
  const apply = (w: number, h: number) => {
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.max(1, Math.round(w * dpr)), bh = Math.max(1, Math.round(h * dpr));
    size.w = w; size.h = h; size.dpr = dpr;
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    onResize();
  };
  const ro = new ResizeObserver((entries) => {
    const r = entries[entries.length - 1].contentRect;
    apply(r.width, r.height);
  });
  ro.observe(canvas);
  // DPR change (window moved to another monitor / zoom) → resize backing store.
  let mq: MediaQueryList | null = null;
  const onDpr = () => { apply(size.w, size.h); listenDpr(); };
  const listenDpr = () => {
    mq?.removeEventListener('change', onDpr);
    mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    mq.addEventListener('change', onDpr);
  };
  listenDpr();
  return () => { ro.disconnect(); mq?.removeEventListener('change', onDpr); };
}
