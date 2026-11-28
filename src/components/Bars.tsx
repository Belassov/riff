/**
 * «Now playing» bars (playlist / album rows, sidebar items): three bars bouncing like a tiny equalizer.
 *
 * Not a CSS animation on purpose. The old `riffBars` infinite keyframes (`transform: scaleY`) still ticked on the
 * main thread at the display rate — one style recalc + a full compositor frame per vsync; two indicators cost ≈ 25 %
 * of a core at 200 Hz (docs/audit/round6-perf.md ★2; `will-change` did not help). Now one shared driver writes the
 * three `transform`s at 12 fps from the shared ticker (lib/canvas.ts), only while some indicator is playing — and
 * the ticker stops by itself in a hidden window. Paused = frozen where it was; motion off = a static mark.
 */
import { useEffect, useRef } from 'react';
import { addTick } from '@/lib/canvas';
import { motionOn } from '@/lib/motion';

export function Bars({ paused }: { paused?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => trackBars(ref.current, !!paused), [paused]);
  return <span ref={ref} className={paused ? 'bars paused' : 'bars'} aria-hidden><i /><i /><i /></span>;
}

const FPS = 12;
/** One bounce (the old keyframes: .9 s, bars .3 s apart, scaleY .3 ↔ 1, ease-in-out). */
const PERIOD_MS = 900;
const STATIC = [0.55, 1, 0.75];

const live = new Set<HTMLElement>();
const written = new WeakMap<HTMLElement, string>();
let stop: (() => void) | null = null;
let last = -1e9;

/** Bar `i` at time `now` (ms): .3 … 1 on a cosine (≈ the old ease-in-out keyframes). */
export function barScale(now: number, i: number): number {
  const p = now / PERIOD_MS + i / 3;
  return 0.3 + 0.35 * (1 - Math.cos(2 * Math.PI * p));
}

function write(el: HTMLElement, now: number) {
  const on = motionOn();
  const k = [0, 1, 2].map((i) => (on ? barScale(now, i) : STATIC[i]).toFixed(2));
  const v = k.join();
  if (written.get(el) === v) return; // same frame (motion off, or a 12 fps step not reached) → no style change
  written.set(el, v);
  for (let i = 0; i < 3; i++) {
    const b = el.children[i] as HTMLElement | undefined;
    if (b) b.style.transform = `scaleY(${k[i]})`;
  }
}

function tick(now: number) {
  if (now - last < 1000 / FPS - 4) return;
  last = now;
  for (const el of live) write(el, now);
  if (!live.size && stop) { stop(); stop = null; }
}

/** Animate `el` while playing; a paused indicator is drawn once (frozen). Returns the cleanup. */
export function trackBars(el: HTMLElement | null, paused: boolean): () => void {
  if (!el) return () => {};
  write(el, performance.now());
  if (paused) return () => {};
  live.add(el);
  if (!stop) stop = addTick(tick);
  return () => { live.delete(el); };
}

/** Indicators being animated (tests / perf probes). */
export const liveBars = () => live.size;
