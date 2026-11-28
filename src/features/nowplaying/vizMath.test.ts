import { describe, expect, it } from 'vitest';
import { createLevels, stepLevels, ATTACK, PEAK_HOLD } from './vizMath';

const F = 1 / 60;

describe('viz smoothing', () => {
  it('attack is .45 per 60 Hz frame and frame-rate independent', () => {
    const a = createLevels(1);
    stepLevels(a, () => 1, 0, F);
    expect(a.lv[0]).toBeCloseTo(ATTACK, 5);
    const b = createLevels(1);
    stepLevels(b, () => 1, 0, F / 2); stepLevels(b, () => 1, F / 2, F / 2);
    expect(b.lv[0]).toBeCloseTo(ATTACK, 5);
  });
  it('decays to zero and reports idle', () => {
    const L = createLevels(2);
    for (let i = 0; i < 30; i++) stepLevels(L, () => 1, i * F, F);
    let t = 30 * F, alive = true, frames = 0;
    while (alive && frames < 1000) { alive = stepLevels(L, () => 0, t, F); t += F; frames++; }
    expect(alive).toBe(false);
    expect(L.lv[0]).toBe(0); expect(L.pk[0]).toBe(0);
    expect(frames).toBeGreaterThan(30); // smooth fall, not instant
  });
  it('peak holds for .5 s then falls', () => {
    const L = createLevels(1);
    for (let i = 0; i < 30; i++) stepLevels(L, () => 0.8, i * F, F);
    const peak = L.pk[0]; const t0 = 30 * F;
    let t = t0;
    while (t < t0 + PEAK_HOLD - 0.05) { stepLevels(L, () => 0, t, F); t += F; }
    expect(L.pk[0]).toBeCloseTo(peak, 5);
    for (let i = 0; i < 20; i++) { stepLevels(L, () => 0, t, F); t += F; }
    expect(L.pk[0]).toBeLessThan(peak);
    expect(L.pk[0]).toBeGreaterThanOrEqual(L.lv[0]);
  });
  it('clamps targets', () => {
    const L = createLevels(1);
    for (let i = 0; i < 60; i++) stepLevels(L, () => 5, i * F, F);
    expect(L.lv[0]).toBeLessThanOrEqual(1);
  });
});
