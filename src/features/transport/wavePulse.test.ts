import { describe, expect, it } from 'vitest';
import type { VizFrame } from '@/api/types';
import { PulseDetector, type PulseTuning } from './wavePulse';

const T: PulseTuning = {
  lowBands: 10, lowWeight: 2, rmsWeight: 2, thresholdK: 3, floor: 0.06, adaptTau: 1.5, refractory: 0.25, attack: 0.01, decay: 0.22, breatheTau: 0.1,
};
const F = 1 / 60;

/** Synthetic music: a kick every `period` s (low bands + RMS jump, ~100 ms decay) over a noisy bed. */
function frameAt(t: number, period: number, seed: { v: number }): VizFrame {
  const rnd = () => { seed.v = (seed.v * 16807) % 2147483647; return seed.v / 2147483647; };
  const ph = (t % period) / period, kick = Math.exp(-((t % period) / 0.1));
  const bands = Array.from({ length: 36 }, (_, i) => Math.min(1, 0.35 + 0.08 * (rnd() - 0.5) + (i < 10 ? 0.5 * kick : 0.1 * kick)));
  const rms = 0.55 + 0.2 * kick + 0.02 * (rnd() - 0.5);
  void ph;
  return { bands, rmsL: rms, rmsR: rms, peakL: rms + 0.15, peakR: rms + 0.15 };
}

describe('wave pulse beat detector', () => {
  it('locks onto a steady kick (≈120 bpm) and ignores the bed', () => {
    const d = new PulseDetector(T); const seed = { v: 7 };
    for (let k = 0; k < 60 * 20; k++) { d.frame(frameAt(k * F, 0.5, seed), F); d.step(F, true); }
    // 20 s at 120 bpm = 40 kicks (allow warm-up misses)
    expect(d.beats).toBeGreaterThanOrEqual(34);
    expect(d.beats).toBeLessThanOrEqual(42);
  });
  it('no beats on a steady signal', () => {
    const d = new PulseDetector(T); const seed = { v: 3 };
    for (let k = 0; k < 600; k++) {
      const f = frameAt(0.45, 0.5, seed); // frozen phase: bed noise only
      d.frame({ ...f, bands: f.bands.map(() => 0.4 + 0.02 * Math.sin(k)) }, F); d.step(F, true);
    }
    expect(d.beats).toBe(0);
  });
  it('envelope: fast attack, exponential decay, refractory', () => {
    const d = new PulseDetector(T); const seed = { v: 11 };
    for (let k = 0; k < 120; k++) { d.frame(frameAt(0.45, 0.5, seed), F); d.step(F, true); }
    const quiet = frameAt(0.45, 0.5, seed);
    const hit: VizFrame = { ...quiet, bands: quiet.bands.map((b, i) => (i < 10 ? 1 : b + 0.2)), rmsL: 0.9, rmsR: 0.9 };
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
});
