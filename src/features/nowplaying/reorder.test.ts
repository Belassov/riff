import { describe, expect, it, vi } from 'vitest';
import { canShuffleQueue, gapAt, isNoopGap, moveToGap, shuffledQueue } from './reorder';
import { snapDb } from '@/store/eq';

describe('queue reorder', () => {
  const a = ['a', 'b', 'c', 'd'];
  it('moves down / up / to ends', () => {
    expect(moveToGap(a, 0, 2)).toEqual(['b', 'a', 'c', 'd']);
    expect(moveToGap(a, 3, 1)).toEqual(['a', 'd', 'b', 'c']);
    expect(moveToGap(a, 1, 4)).toEqual(['a', 'c', 'd', 'b']);
    expect(moveToGap(a, 2, 0)).toEqual(['c', 'a', 'b', 'd']);
  });
  it('no-op gaps keep order', () => {
    expect(moveToGap(a, 1, 1)).toEqual(a);
    expect(moveToGap(a, 1, 2)).toEqual(a);
    expect(isNoopGap(1, 1)).toBe(true); expect(isNoopGap(1, 2)).toBe(true); expect(isNoopGap(1, 3)).toBe(false);
  });
  it('handles duplicates by index', () => {
    expect(moveToGap([5, 5, 7], 1, 3)).toEqual([5, 7, 5]);
  });
  it('gapAt uses row midpoints', () => {
    const mids = [10, 30, 50];
    expect(gapAt(0, mids)).toBe(0); expect(gapAt(20, mids)).toBe(1); expect(gapAt(49, mids)).toBe(2); expect(gapAt(99, mids)).toBe(3);
  });
});

describe('queue shuffle', () => {
  it('changes the visible order even if every random swap leaves it alone', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    try {
      const source = [5, 5, 7];
      expect(shuffledQueue(source)).toEqual([7, 5, 5]);
      expect(source).toEqual([5, 5, 7]);
    } finally {
      random.mockRestore();
    }
  });

  it('only offers shuffle when at least two distinct tracks are queued', () => {
    expect(canShuffleQueue([])).toBe(false);
    expect(canShuffleQueue([1])).toBe(false);
    expect(canShuffleQueue([1, 1])).toBe(false);
    expect(canShuffleQueue([1, 1, 2])).toBe(true);
  });
});

describe('eq snapping', () => {
  it('snaps to .5 dB and clamps to ±12', () => {
    expect(snapDb(3.26)).toBe(3.5); expect(snapDb(-0.2)).toBe(0); expect(snapDb(40)).toBe(12); expect(snapDb(-13)).toBe(-12);
  });
});
