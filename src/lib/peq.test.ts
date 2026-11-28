import { describe, expect, it } from 'vitest';
import type { ParametricEq } from '@/api/types';
import { headroomDb, interpCurve, responseDb, scaledFilters } from './peq';

// Same numbers as the bundled DT 770 PRO profile (oratory1990) — see crates/riff-engine/src/dsp/profiles/.
const DT770: ParametricEq = {
  preampDb: -5.1,
  filters: [
    { kind: 'lowShelf', freqHz: 105, q: 0.7, gainDb: -3.0 },
    { kind: 'peaking', freqHz: 6430, q: 0.97, gainDb: -4.2 },
    { kind: 'peaking', freqHz: 3684, q: 2.88, gainDb: 6.8 },
    { kind: 'peaking', freqHz: 213, q: 2.46, gainDb: 3.5 },
    { kind: 'peaking', freqHz: 139, q: 4.92, gainDb: -3.9 },
    { kind: 'highShelf', freqHz: 10000, q: 0.7, gainDb: -5.4 },
    { kind: 'peaking', freqHz: 93, q: 3.0, gainDb: 3.5 },
    { kind: 'peaking', freqHz: 9561, q: 1.86, gainDb: 2.3 },
    { kind: 'peaking', freqHz: 45, q: 1.74, gainDb: -1.3 },
    { kind: 'peaking', freqHz: 119, q: 5.83, gainDb: -2.1 },
  ],
};

describe('peq (mirror of riff-engine dsp::headphone)', () => {
  it('peak and shelf reach their level', () => {
    const [pk] = responseDb([{ kind: 'peaking', freqHz: 1000, q: 1.41, gainDb: 6 }], [1000]);
    expect(Math.abs(pk - 6)).toBeLessThan(0.3);
    const ls = responseDb([{ kind: 'lowShelf', freqHz: 105, q: 0.7, gainDb: -3 }], [105, 15, 3000]);
    expect(Math.abs(ls[0] + 1.5)).toBeLessThan(0.3);
    expect(Math.abs(ls[1] + 3)).toBeLessThan(0.3);
    expect(Math.abs(ls[2])).toBeLessThan(0.05);
  });

  it('strength and bass strength scale gains', () => {
    const half = scaledFilters(DT770, 0.5, 1);
    expect(half[2].gainDb).toBe(3.4);
    const keep = scaledFilters(DT770, 1, 0);
    expect(keep[0].gainDb).toBe(0); // 105 Hz shelf → bass
    expect(keep[2].gainDb).toBe(6.8); // 3.7 kHz untouched
  });

  it('headroom matches the engine (≈ −5.16 dB for DT 770 PRO)', () => {
    expect(Math.abs(headroomDb(scaledFilters(DT770, 1, 1)) + 5.16)).toBeLessThan(0.05);
    expect(headroomDb([{ kind: 'peaking', freqHz: 1000, q: 1, gainDb: -6 }])).toBe(0);
  });

  it('interpolates curves on a log axis', () => {
    expect(interpCurve([100, 1000], [0, 10], 316.23)).toBeCloseTo(5, 1);
    expect(interpCurve([100, 1000], [0, 10], 10)).toBe(0);
    expect(interpCurve([100, 1000], [0, 10], 1e5)).toBe(10);
  });
});
