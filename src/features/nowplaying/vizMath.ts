/**
 * Level smoothing for spectrum / VU (DESIGN_BRIEF §4.5): attack .45, decay .1, peak hold .5 s.
 * Coefficients are per 60 Hz frame and normalized by dt, so behaviour is the same at 30/60/144 Hz.
 */
export const ATTACK = 0.45;
export const DECAY = 0.1;
export const PEAK_HOLD = 0.5;
/** Peak marker fall speed after hold, in full-scale units per second (0.01 / frame @ 60 Hz). */
export const PEAK_FALL = 0.6;

export interface Levels {
  /** Smoothed level 0..1. */
  lv: Float32Array;
  /** Peak marker 0..1. */
  pk: Float32Array;
  /** Time (s) the peak was last raised. */
  pkT: Float64Array;
}

export const createLevels = (n: number): Levels => ({ lv: new Float32Array(n), pk: new Float32Array(n), pkT: new Float64Array(n) });

const coef = (a: number, dt: number) => 1 - Math.pow(1 - a, dt * 60);

/**
 * Advance one frame. `target(i)` returns the raw 0..1 value for slot i (return 0 when paused/stopped
 * so bars fall smoothly). `now` and `dt` in seconds. Returns true while anything is still above zero
 * (callers stop their rAF loop when idle && false).
 */
export function stepLevels(L: Levels, target: (i: number) => number, now: number, dt: number): boolean {
  dt = Math.max(0, Math.min(0.1, dt));
  const ka = coef(ATTACK, dt), kd = coef(DECAY, dt), fall = PEAK_FALL * dt;
  let alive = false;
  for (let i = 0; i < L.lv.length; i++) {
    let t = target(i);
    t = t > 0 ? (t < 1 ? t : 1) : 0;
    let v = L.lv[i];
    v += (t - v) * (t > v ? ka : kd);
    if (v < 0.002 && t === 0) v = 0;
    L.lv[i] = v;
    if (v >= L.pk[i]) { L.pk[i] = v; L.pkT[i] = now; }
    else if (now - L.pkT[i] > PEAK_HOLD) L.pk[i] = Math.max(v, L.pk[i] - fall);
    if (L.lv[i] > 0 || L.pk[i] > 0.002) alive = true; else L.pk[i] = 0;
  }
  return alive;
}
