/**
 * Mouse-wheel scrolling at half the browser's speed, smooth (Мико, 0.4.4: the wheel scrolled too fast; WebView2 has no
 * wheel speed setting). One window listener in the bubble phase: anything that already handled the wheel itself
 * (volume, waveform seek, EQ sliders, the fullscreen view — they call preventDefault) is left alone, Ctrl+wheel (zoom)
 * and horizontal / Shift scrolling stay native. The nearest element that can scroll in the wheel's direction gets an
 * eased scroll toward a target that each notch moves by `WHEEL_SCALE` × the native distance; chaining to the parent
 * stops at `overscroll-behavior: contain` like native scrolling. The animation runs on the shared ticker at the
 * display rate (AGENTS.md §3) and stops by itself; grabbing the scrollbar meanwhile hands the element back.
 */
import { addTick } from './canvas';

export const WHEEL_SCALE = 0.5;
/** Time constant of the ease toward the target (ms): ≈ 3τ to arrive, close to Chromium's own smooth wheel scroll. */
const TAU_MS = 55;

interface Anim { target: number; last: number; at: number; stop: () => void }
const anims = new Map<HTMLElement, Anim>();

const canScroll = (el: HTMLElement, dy: number) =>
  dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;

/** The element a vertical wheel at `start` should scroll, or null to let the browser decide. */
export function wheelTarget(start: EventTarget | null, dy: number): HTMLElement | null {
  for (let n = start instanceof Element ? start : null; n && n !== document.documentElement; n = n.parentElement) {
    if (!(n instanceof HTMLElement)) continue;
    const cs = getComputedStyle(n);
    if ((cs.overflowY !== 'auto' && cs.overflowY !== 'scroll') || n.scrollHeight <= n.clientHeight + 1) continue;
    if (canScroll(n, dy)) return n;
    if (cs.overscrollBehaviorY === 'contain' || cs.overscrollBehaviorY === 'none') return null;
  }
  return null;
}

/** Pixels the browser would scroll for this event (lines / pages converted). */
export function wheelPixels(e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, pageHeight: number): number {
  return e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * pageHeight : e.deltaY;
}

function scrollBy(el: HTMLElement, px: number) {
  const max = el.scrollHeight - el.clientHeight;
  const cur = anims.get(el);
  const target = Math.max(0, Math.min(max, (cur ? cur.target : el.scrollTop) + px));
  if (cur) { cur.target = target; return; }
  const a: Anim = { target, last: el.scrollTop, at: 0, stop: () => {} };
  anims.set(el, a);
  const end = () => { a.stop(); anims.delete(el); };
  a.stop = addTick((now) => {
    if (!el.isConnected || Math.abs(el.scrollTop - a.last) > 2) { end(); return; } // gone, or the user took over
    const dt = a.at ? Math.min(64, now - a.at) : 16; a.at = now;
    const before = el.scrollTop, diff = a.target - before;
    if (Math.abs(diff) < 1) { el.scrollTop = a.target; end(); return; }
    el.scrollTop = before + diff * (1 - Math.exp(-dt / TAU_MS));
    // a step that rounds away (device-pixel snapping) or hits the end must not spin forever
    if (el.scrollTop === before) { el.scrollTop = a.target; end(); return; }
    a.last = el.scrollTop;
  }, { fullRate: () => true });
}

let installed = false;
export function installWheelScroll() {
  if (installed) return; installed = true;
  window.addEventListener('wheel', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.shiftKey || !e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    const el = wheelTarget(e.target, e.deltaY); if (!el) return;
    e.preventDefault();
    scrollBy(el, wheelPixels(e, el.clientHeight) * WHEEL_SCALE);
  }, { passive: false });
}
