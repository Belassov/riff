import { describe, expect, it } from 'vitest';
import type { VizFrame } from '@/api/types';
import { PulseDetector } from './wavePulse';

const F = 1 / 60;
const rng = (seed: { v: number }) => { seed.v = (seed.v * 16807) % 2147483647; return seed.v / 2147483647; };
const flat = (v = 0.4) => Array.from({ length: 36 }, () => v);

/** Engine frames: onset ≈0.5 ± noise (whitened SuperFlux units), a hit of `hit` every `period` s. */
function engineFrame(k: number, period: number, seed: { v: number }, hit = 5): VizFrame {
  const t = k * F, onKick = Math.floor(t / period) !== Math.floor((t - F) / period);
  const o = 0.3 + 0.5 * rng(seed) + (onKick ? hit : 0);
  return { bands: flat(), rmsL: 0.6, rmsR: 0.6, peakL: 0.7, peakR: 0.7, onset: o, onsetLow: o };
}

/** Legacy frames (no `onset`): a kick every `period` s in the display bands + RMS over a noisy bed. */
function legacyFrame(t: number, period: number, seed: { v: number }): VizFrame {
  const kick = Math.exp(-((t % period) / 0.1));
  const bands = Array.from({ length: 36 }, (_, i) => Math.min(1, 0.35 + 0.08 * (rng(seed) - 0.5) + (i < 10 ? 0.5 * kick : 0.1 * kick)));
  const rms = 0.55 + 0.2 * kick + 0.02 * (rng(seed) - 0.5);
  return { bands, rmsL: rms, rmsR: rms, peakL: rms + 0.15, peakR: rms + 0.15 };
}

describe('wave pulse beat detector', () => {
  it('engine onsets: locks onto a steady kick (120 bpm) and ignores the bed', () => {
    const d = new PulseDetector(); const seed = { v: 7 };
    for (let k = 0; k < 60 * 20; k++) { d.frame(engineFrame(k, 0.5, seed), F); d.step(F, true); }
    expect(d.beats).toBeGreaterThanOrEqual(36); // 40 kicks in 20 s, warm-up may miss one or two
    expect(d.beats).toBeLessThanOrEqual(41);
  });
  it('engine onsets: nothing on a busy but steady signal', () => {
    const d = new PulseDetector(); const seed = { v: 3 };
    for (let k = 0; k < 600; k++) { d.frame(engineFrame(k, 1e9, seed), F); d.step(F, true); }
    expect(d.beats).toBe(0);
  });
  it('engine onsets: one beat per hit even when the hit spans frames (re-arm)', () => {
    const d = new PulseDetector(); const seed = { v: 5 };
    for (let k = 0; k < 120; k++) d.frame(engineFrame(k, 1e9, seed), F);
    const base = d.beats;
    // a hit that stays high for 20 frames (≈330 ms, longer than the refractory period)
    for (let k = 0; k < 20; k++) d.frame({ ...engineFrame(0, 1e9, seed), onset: 6 }, F);
    expect(d.beats - base).toBe(1);
  });
  it('legacy band flux (mock / older backend) still finds the kick', () => {
    const d = new PulseDetector(); const seed = { v: 7 };
    for (let k = 0; k < 60 * 20; k++) { d.frame(legacyFrame(k * F, 0.5, seed), F); d.step(F, true); }
    expect(d.beats).toBeGreaterThanOrEqual(34);
    expect(d.beats).toBeLessThanOrEqual(42);
  });
  it('envelope: fast attack, exponential decay, refractory', () => {
    const d = new PulseDetector(); const seed = { v: 11 };
    for (let k = 0; k < 120; k++) { d.frame(engineFrame(k, 1e9, seed), F); d.step(F, true); }
    const quiet = engineFrame(0, 1e9, seed), hit: VizFrame = { ...quiet, onset: 6 };
    expect(d.frame(hit, F)).toBe(true);
    d.step(F, true);
    expect(d.env).toBeGreaterThan(0.4); // within one frame (attack ≈10 ms)
    d.step(F, true);
    const peak = d.env;
    expect(d.frame(quiet, F)).toBe(false);
    expect(d.frame(hit, F)).toBe(false); // refractory
    for (let k = 0; k < 13; k++) d.step(F, true); // ≈ one decay constant
    expect(d.env).toBeLessThan(peak * 0.5);
    expect(d.env).toBeGreaterThan(peak * 0.2);
  });
  it('rewarm: the jump of a seek is not a beat, the next hit is', () => {
    const d = new PulseDetector(); const seed = { v: 13 };
    for (let k = 0; k < 120; k++) d.frame(engineFrame(k, 1e9, seed), F);
    d.rewarm();
    expect(d.frame({ ...engineFrame(0, 1e9, seed), onset: 9 }, F)).toBe(false);
    for (let k = 0; k < 30; k++) d.frame(engineFrame(k, 1e9, seed), F);
    expect(d.frame({ ...engineFrame(0, 1e9, seed), onset: 6 }, F)).toBe(true);
  });
});
