/**
 * Helpers for 60fps canvas widgets (waveform, spectrum, VU, time text).
 *  - `addTick(fn)`   one shared requestAnimationFrame loop; runs only while something is registered.
 *  - `palette()`     theme colours read from CSS variables once per theme change (not per frame).
 *  - `onThemeChange` notify idle canvases to redraw after a style/mode switch.
 *  - `fitCanvas`     ResizeObserver → backing store sized with devicePixelRatio.
 */

// ---------------------------------------------------------------- ticker
type Tick = (now: number) => void;
const ticks = new Set<Tick>();
let raf = 0;
function loop(now: number) {
  raf = 0;
  for (const f of ticks) f(now);
  if (ticks.size && !raf) raf = requestAnimationFrame(loop);
}
/** Register a per-frame callback. Returns remove(). Safe to call remove() from inside the callback. */
export function addTick(fn: Tick): () => void {
  ticks.add(fn);
  if (!raf) raf = requestAnimationFrame(loop);
  return () => { ticks.delete(fn); };
}
/** Number of active per-frame callbacks (debug / perf probes). */
export const activeTicks = () => ticks.size;

// ---------------------------------------------------------------- palette
export interface Palette {
  acc: string; acc2: string; accFg: string; tx: string; mu: string; line: string; line2: string; s1: string; s3: string;
  vu1: string; vu2: string; vu3: string;
}
let cached: Palette | null = null;
const themeListeners = new Set<() => void>();

/** Current theme colours (cached until <html data-style|data-mode|data-accent> changes; data-accent = «Акцент из обложки», lib/coverAccent.ts). */
export function palette(): Palette {
  if (cached) return cached;
  const cs = getComputedStyle(document.documentElement);
  const v = (k: string) => cs.getPropertyValue(k).trim() || '#888';
  cached = {
    acc: v('--acc'), acc2: v('--acc2'), accFg: v('--acc-fg'), tx: v('--tx'), mu: v('--mu'), line: v('--line'), line2: v('--line2'),
    s1: v('--s1'), s3: v('--s3'), vu1: v('--vu1'), vu2: v('--vu2'), vu3: v('--vu3'),
  };
  return cached;
}

/** Called (in a microtask, after the theme attributes are applied) whenever style/mode changes. */
export function onThemeChange(fn: () => void): () => void {
  themeListeners.add(fn);
  return () => { themeListeners.delete(fn); };
}

if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
  new MutationObserver(() => { cached = null; for (const f of themeListeners) f(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-style', 'data-mode', 'data-accent'] });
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
