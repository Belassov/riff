/**
 * Motion helpers (tokens + rules live in src/styles/motion.css). Every helper is a no-op when motion
 * is off (settings.animations = false → <html data-motion="off">, or prefers-reduced-motion).
 *
 *   flipFrom(el, rect, opts)   — FLIP: element was at `rect`, glide it from there to where it is now.
 *   glide(el, dx, dy)          — rows: offset by (dx,dy) via the `translate` property, then ease back to 0
 *                                (does not touch `transform`, which virtualized rows use for positioning).
 *   staggerIn(els)             — one-shot entrance (opacity + 6px), 10 ms stagger capped at 120 ms total.
 * Web Animations are interruptible and never block input; the animated content is live from frame 0.
 */

const reduced = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
/** True when animations should run. */
export const motionOn = () => document.documentElement.dataset.motion !== 'off' && !reduced?.matches;

const cssMs = (name: string, fallback: number) => {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
  return Number.isFinite(v) ? v : fallback;
};

/** FLIP an element from a previous viewport rect to its current box (translate + scale), on the compositor. */
export function flipFrom(el: HTMLElement | null, from: DOMRect | null, opts: { duration?: number; scale?: boolean } = {}) {
  if (!el || !from || !motionOn()) return;
  const to = el.getBoundingClientRect(); if (!to.width || !to.height) return;
  const dx = from.left - to.left, dy = from.top - to.top;
  const sx = opts.scale === false ? 1 : from.width / to.width, sy = opts.scale === false ? 1 : from.height / to.height;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01) return;
  const dur = opts.duration ?? cssMs('--dur-3', 200);
  el.animate(
    [{ transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` }, { transformOrigin: '0 0', transform: 'none' }],
    { duration: dur, easing: 'cubic-bezier(.22,1,.36,1)' },
  );
}

/** Offset an element by (dx, dy) and ease it back into place using the independent `translate` property. */
export function glide(el: HTMLElement, dx: number, dy: number, duration = cssMs('--dur-3', 200)) {
  if (!motionOn() || (!dx && !dy)) return;
  el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], { duration, easing: 'cubic-bezier(.22,1,.36,1)' });
}

/** One-shot staggered entrance for a handful of elements (first visible rows after a playlist switch). */
export function staggerIn(els: HTMLElement[], step = 10, duration = cssMs('--dur-3', 200)) {
  if (!motionOn()) return;
  els.forEach((el, i) => el.animate(
    [{ opacity: 0, translate: '0 6px' }, { opacity: 1, translate: '0 0' }],
    { duration, delay: Math.min(120, i * step), easing: 'cubic-bezier(.22,1,.36,1)', fill: 'backwards' },
  ));
}
