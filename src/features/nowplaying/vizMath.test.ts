import { describe, expect, it } from 'vitest';
import { bandAt, createLevels, stepLevels, PEAK_HOLD, SPECTRUM_BANDS } from './vizMath';

const F = 1 / 60;

describe('viz ballistics', () => {
  it('attack is near-instant and frame-rate independent', () => {
    const a = createLevels(1);
    stepLevels(a, () => 1, 0, F);
    expect(a.lv[0]).toBeGreaterThan(0.85);
    const b = createLevels(1);
    stepLevels(b, () => 1, 0, F / 2); stepLevels(b, () => 1, F / 2, F / 2);
    expect(b.lv[0]).toBeCloseTo(a.lv[0], 5);
  });
  it('release is quick but not instant, and the same at 60 and 144 Hz', () => {
    const fall = (fps: number) => {
      const L = createLevels(1); const d = 1 / fps;
      let t = 0;
      for (; t < 0.3; t += d) stepLevels(L, () => 1, t, d);
      const t0 = t;
      for (; t < t0 + 0.1; t += d) stepLevels(L, () => 0, t, d);
      return L.lv[0];
    };
    const v60 = fall(60), v144 = fall(144);
    expect(v60).toBeGreaterThan(0.2); // not a cliff
    expect(v60).toBeLessThan(0.6); // but clearly falling within 100 ms
    expect(Math.abs(v60 - v144)).toBeLessThan(0.06);
  });
  it('decays to zero and reports idle', () => {
    const L = createLevels(2);
    for (let i = 0; i < 30; i++) stepLevels(L, () => 1, i * F, F);
    let t = 30 * F, alive = true, frames = 0;
    while (alive && frames < 1000) { alive = stepLevels(L, () => 0, t, F); t += F; frames++; }
    expect(alive).toBe(false);
    expect(L.lv[0]).toBe(0); expect(L.pk[0]).toBe(0);
    expect(frames).toBeGreaterThan(30); // peak hold + fall, not instant
    expect(frames).toBeLessThan(120);
  });
  it('peak holds for .5 s then falls with gravity', () => {
    const L = createLevels(1);
    for (let i = 0; i < 30; i++) stepLevels(L, () => 0.8, i * F, F);
    const peak = L.pk[0]; const t0 = 30 * F;
    let t = t0;
    while (t < t0 + PEAK_HOLD - 0.05) { stepLevels(L, () => 0, t, F); t += F; }
    expect(L.pk[0]).toBeCloseTo(peak, 5);
    const drops: number[] = [];
    for (let i = 0; i < 20; i++) { const p = L.pk[0]; stepLevels(L, () => 0, t, F); t += F; drops.push(p - L.pk[0]); }
    expect(L.pk[0]).toBeLessThan(peak);
    expect(L.pk[0]).toBeGreaterThanOrEqual(L.lv[0]);
    expect(drops[15]).toBeGreaterThan(drops[6]); // accelerating
  });
  it('explicit peak input raises the cap above the bar', () => {
    const L = createLevels(1);
    stepLevels(L, () => 0.4, 0, F, () => 0.9);
    expect(L.pk[0]).toBeCloseTo(0.9, 5);
    expect(L.lv[0]).toBeLessThan(0.45);
  });
  it('clamps targets', () => {
    const L = createLevels(1);
    for (let i = 0; i < 60; i++) stepLevels(L, () => 5, i * F, F, () => 7);
    expect(L.lv[0]).toBeLessThanOrEqual(1);
    expect(L.pk[0]).toBeLessThanOrEqual(1);
  });
});

describe('bandAt', () => {
  const bands = [0, 1, 0.5, 0.25];
  it('preserves the native slots when low bands are silent', () => {
    const nativeBands = Array.from({ length: 36 }, (_, i) => i < 4 ? 0 : i / 36);
    const bars = Array.from({ length: SPECTRUM_BANDS }, (_, i) => bandAt(nativeBands, i, SPECTRUM_BANDS));
    expect(bars).toEqual(nativeBands);
  });
  it('keeps the end points and interpolates in between', () => {
    const n = 10;
    expect(bandAt(bands, 0, n)).toBeCloseTo(0, 6);
    expect(bandAt(bands, n - 1, n)).toBeCloseTo(0.25, 6);
    for (let i = 0; i < n; i++) { const v = bandAt(bands, i, n); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    expect(bandAt(bands, 3, n)).toBeCloseTo(1, 6); // x = 3·3/9 = 1 → exactly band 1
  });
  it('handles empty input', () => { expect(bandAt([], 0, 8)).toBe(0); });
});
