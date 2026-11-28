import { describe, expect, it } from 'vitest';
import { headHeight, rowHeight, snapPx } from './theme';

describe('device-pixel snapping', () => {
  it('keeps design sizes at 100 % and 150 %', () => {
    expect(rowHeight('medium', 1)).toBe(38);
    expect(rowHeight('compact', 1)).toBe(30);
    expect(rowHeight('medium', 1.5)).toBe(38); // 57 device px
  });
  it('rounds to whole device pixels at fractional scales', () => {
    for (const ratio of [1.25, 1.75, 2.25]) {
      for (const h of [rowHeight('medium', ratio), rowHeight('compact', ratio), headHeight(ratio), snapPx(17, ratio)]) {
        expect(Math.abs(h * ratio - Math.round(h * ratio))).toBeLessThan(1e-9);
      }
    }
    expect(rowHeight('medium', 1.25)).toBeCloseTo(38.4); // 48 device px instead of 47.5
  });
});
