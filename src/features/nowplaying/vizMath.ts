/**
 * Level ballistics for spectrum / VU, like a hardware analyzer:
 *  - attack: near-instant (τ 8 ms → 88 % of a step in one 60 Hz frame);
 *  - release: exponential (τ 110 ms) but never slower than a gravity fall (bars "drop");
 *  - peak caps: hold .5 s, then fall with gravity (accelerating), raised instantly by the bar or by an
 *    explicit peak input (VU: the engine's sample peak).
 * Everything is integrated over real dt, so behaviour is the same at 30/60/144 Hz.
 */
export const ATTACK_TAU = 0.008;
export const RELEASE_TAU = 0.11;
/** Bar gravity, full-scale units / s². */
export const GRAVITY = 7;
export const PEAK_HOLD = 0.5;
/** Peak cap gravity after the hold, full-scale units / s² (full height falls in ≈0.8 s). */
export const PEAK_GRAVITY = 3;
/** Native spectrum slots, matching riff-engine's `viz::BANDS`. */
export const SPECTRUM_BANDS = 36;

export interface Levels {
  /** Smoothed level 0..1. */
  lv: Float32Array;
  /** Bar fall velocity (units/s). */
  vel: Float32Array;
  /** Peak marker 0..1. */
  pk: Float32Array;
  /** Peak marker fall velocity (units/s). */
  pkV: Float32Array;
  /** Time (s) the peak was last raised. */
  pkT: Float64Array;
}

export const createLevels = (n: number): Levels => ({
  lv: new Float32Array(n), vel: new Float32Array(n), pk: new Float32Array(n), pkV: new Float32Array(n), pkT: new Float64Array(n),
});

const clamp01 = (t: number) => (t > 0 ? (t < 1 ? t : 1) : 0);

/**
 * Advance one frame. `target(i)` returns the raw 0..1 value for slot i (return 0 when paused/stopped
 * so bars fall smoothly); optional `peak(i)` raises the cap above the bar. `now` and `dt` in seconds.
 * Returns true while anything is still above zero (callers stop their rAF loop when idle && false).
 */
export function stepLevels(L: Levels, target: (i: number) => number, now: number, dt: number, peak?: (i: number) => number): boolean {
  dt = Math.max(0, Math.min(0.1, dt));
  const ka = 1 - Math.exp(-dt / ATTACK_TAU), kr = 1 - Math.exp(-dt / RELEASE_TAU);
  let alive = false;
  for (let i = 0; i < L.lv.length; i++) {
    const t = clamp01(target(i));
    let v = L.lv[i];
    if (t >= v) {
      v += (t - v) * ka;
      L.vel[i] = 0;
    } else {
      const vel = L.vel[i] + GRAVITY * dt;
      L.vel[i] = vel;
      v = Math.max(t, v - Math.max((v - t) * kr, vel * dt));
    }
    if (v < 0.002 && t === 0) v = 0;
    L.lv[i] = v;
    const p = peak ? Math.max(v, clamp01(peak(i))) : v;
    if (p >= L.pk[i] - 1e-6) { L.pk[i] = Math.max(p, L.pk[i]); L.pkT[i] = now; L.pkV[i] = 0; }
    else if (now - L.pkT[i] > PEAK_HOLD) {
      L.pkV[i] += PEAK_GRAVITY * dt;
      L.pk[i] = Math.max(p, L.pk[i] - L.pkV[i] * dt);
    }
    if (L.lv[i] > 0 || L.pk[i] > 0.002) alive = true; else L.pk[i] = 0;
  }
  return alive;
}

/** Value of display bar `i` of `n` from `bands` (cosine-interpolated when n ≠ bands.length). Pure. */
export function bandAt(bands: ArrayLike<number>, i: number, n: number): number {
  const m = bands.length;
  if (!m) return 0;
  if (n === m || n <= 1) return bands[Math.min(i, m - 1)] ?? 0;
  const x = (i * (m - 1)) / (n - 1), k = Math.min(m - 2, Math.floor(x)), t = (1 - Math.cos(Math.PI * (x - k))) / 2;
  return bands[k] + (bands[k + 1] - bands[k]) * t;
}
