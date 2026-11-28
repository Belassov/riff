import { describe, expect, it } from 'vitest';
import { Lru, barCount, fracAt, resamplePeaks } from './waveData';

describe('waveform helpers', () => {
  it('resample takes bucket max when downsampling', () => {
    const r = resamplePeaks([0.1, 0.9, 0.2, 0.3, 0.5, 0.4], 3);
    expect(Array.from(r).map((v) => +v.toFixed(2))).toEqual([0.9, 0.3, 0.5]);
  });
  it('resample repeats when upsampling and handles empty', () => {
    expect(Array.from(resamplePeaks([0.5, 1], 4))).toEqual([0.5, 0.5, 1, 1]);
    expect(resamplePeaks([], 5).length).toBe(5);
    expect(resamplePeaks([1, 2], 0).length).toBe(0);
  });
  it('bar count: 2px bars on 3px step', () => {
    expect(barCount(2)).toBe(1);
    expect(barCount(5)).toBe(2);
    expect(barCount(300)).toBe(100);
    expect(barCount(0)).toBe(0);
  });
  it('fracAt clamps', () => {
    expect(fracAt(-5, 100)).toBe(0);
    expect(fracAt(50, 100)).toBe(0.5);
    expect(fracAt(500, 100)).toBe(1);
    expect(fracAt(5, 0)).toBe(0);
  });
  it('lru evicts least recently used', () => {
    const l = new Lru<number, string>(2);
    l.set(1, 'a'); l.set(2, 'b'); l.get(1); l.set(3, 'c');
    expect(l.has(1)).toBe(true); expect(l.has(2)).toBe(false); expect(l.has(3)).toBe(true); expect(l.size).toBe(2);
  });
});
