import { describe, expect, it } from 'vitest';
import { formatListen, heatLevel, heatPeak, hourSpan, peakText, shares } from './format';

describe('stats formatting', () => {
  it('formats listened time', () => {
    expect(formatListen(0)).toBe('0 мин');
    expect(formatListen(0.4)).toBe('0 мин');
    expect(formatListen(29)).toBe('29 с');
    expect(formatListen(59.7)).toBe('1 мин');
    expect(formatListen(42 * 60)).toBe('42 мин');
    expect(formatListen(3 * 3600 + 7 * 60)).toBe('3 ч 07 мин');
    expect(formatListen(99 * 3600 + 59 * 60)).toBe('99 ч 59 мин');
    expect(formatListen(312 * 3600 + 20 * 60)).toBe('312 ч');
    expect(formatListen(NaN)).toBe('0 мин');
  });

  it('finds the busiest weekday × hour', () => {
    const heat = new Array(168).fill(0);
    expect(heatPeak(heat)).toBeNull();
    heat[4 * 24 + 21] = 5000; heat[2] = 100;
    const p = heatPeak(heat)!;
    expect(p).toEqual({ day: 4, hour: 21, seconds: 5000 });
    expect(peakText(p)).toBe('пятница, 21:00–22:00');
    expect(hourSpan(23)).toBe('23:00–00:00');
  });

  it('heat levels keep quiet cells visible', () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(5, 0)).toBe(0);
    expect(heatLevel(100, 100)).toBe(1);
    expect(heatLevel(1, 100)).toBeGreaterThan(0.2);
    expect(heatLevel(25, 100)).toBeCloseTo(0.57, 2);
  });

  it('percent shares always sum to 100', () => {
    expect(shares([0, 0, 0])).toEqual([0, 0, 0]);
    expect(shares([1, 1, 1])).toEqual([34, 33, 33]);
    expect(shares([50, 30, 20])).toEqual([50, 30, 20]);
    expect(shares([999, 1, 0]).reduce((a, b) => a + b, 0)).toBe(100);
    expect(shares([2, 1])).toEqual([67, 33]);
  });
});
