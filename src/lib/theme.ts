/**
 * Applies style/mode/density to <html data-*>, syncs the native Windows title bar, and keeps
 * row metrics on whole device pixels: at 125 % / 150 % / 175 % Windows scaling a 38 px row is
 * 47.5 / 57 / 66.5 device px — fractional rows blur every 1 px separator. `snapPx()` rounds lengths
 * to the device grid; `--row-h` / `--head-h` are set from it and JS (virtualizers) uses the same numbers.
 */
import { useSyncExternalStore } from 'react';
import { api } from '@/api';
import type { Mode } from '@/store/settings';
import { useSettings } from '@/store/settings';
import type { StyleName } from './styles';

// The theme registry lives in ./styles (import-free); re-exported here for existing call sites.
export { STYLES, isStyleName, type StyleDef, type StyleName } from './styles';

type Density = 'medium' | 'compact';

const dpr = () => window.devicePixelRatio || 1;
/** Round a CSS length to whole device pixels. */
export const snapPx = (css: number, ratio = dpr()) => Math.round(css * ratio) / ratio;
/** Track row height in CSS px for the density (38 / 30 design px, device-pixel snapped). */
export const rowHeight = (density: Density, ratio = dpr()) => snapPx(density === 'compact' ? 30 : 38, ratio);
/** Sticky table header height (34 design px, snapped). */
export const headHeight = (ratio = dpr()) => snapPx(34, ratio);

// ---- devicePixelRatio as an external store (changes when the window moves to another monitor / scaling changes) ----
const dprSubs = new Set<() => void>();
let dprMq: MediaQueryList | null = null;
function watchDpr() {
  dprMq?.removeEventListener('change', onDprChange);
  dprMq = window.matchMedia(`(resolution: ${dpr()}dppx)`);
  dprMq.addEventListener('change', onDprChange);
}
function onDprChange() { watchDpr(); dprSubs.forEach((cb) => cb()); }
export function subscribeDpr(cb: () => void) {
  if (!dprMq) watchDpr();
  dprSubs.add(cb); return () => { dprSubs.delete(cb); };
}
/** Current track row height; re-renders on density or display-scale change. */
export function useRowHeight(): number {
  const density = useSettings((s) => s.density);
  const ratio = useSyncExternalStore(subscribeDpr, dpr);
  return rowHeight(density, ratio);
}

/** Motion on/off (settings.animations): `data-motion="off"` disables every animation/transition (motion.css). */
export function applyMotion(on: boolean) {
  if (on) delete document.documentElement.dataset.motion; else document.documentElement.dataset.motion = 'off';
}

export function applyTheme(style: StyleName, mode: Mode, density: Density) {
  const el = document.documentElement;
  // Switch all colours at once: without this, elements with colour transitions would lag behind the rest.
  el.classList.add('theme-switch');
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('theme-switch')));
  el.dataset.style = style; el.dataset.mode = mode; el.dataset.density = density;
  el.style.setProperty('--row-h', `${rowHeight(density)}px`);
  el.style.setProperty('--head-h', `${headHeight()}px`);
  // Window chrome is generic: every palette defines --s1 / --tx / --line2 as hex.
  const cs = getComputedStyle(el);
  const v = (k: string) => cs.getPropertyValue(k).trim();
  void api.setWindowChrome({ caption: v('--s1'), text: v('--tx'), border: v('--line2'), dark: mode === 'dark' });
}
