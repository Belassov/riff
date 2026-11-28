import { describe, expect, it, vi } from 'vitest';
import { insertAt, moveIndices, rangeKeys, sameList, Selection } from './selection';

describe('Selection', () => {
  it('notifies only keys whose membership changed', () => {
    const s = new Selection();
    const a = vi.fn(), b = vi.fn(), c = vi.fn();
    s.subscribe(1, a); s.subscribe(2, b); s.subscribe(3, c);
    s.set([1, 2]);
    expect(a).toHaveBeenCalledTimes(1); expect(b).toHaveBeenCalledTimes(1); expect(c).not.toHaveBeenCalled();
    s.set([2, 3]);
    expect(a).toHaveBeenCalledTimes(2); expect(b).toHaveBeenCalledTimes(1); expect(c).toHaveBeenCalledTimes(1);
    s.toggle(2);
    expect(b).toHaveBeenCalledTimes(2); expect(s.has(2)).toBe(false);
  });
  it('lists keys in visible order', () => {
    const s = new Selection(); s.set([5, 1, 3]);
    expect(s.list()).toEqual([1, 3, 5]);
    expect(s.list([5, 4, 3, 2, 1])).toEqual([5, 3, 1]);
    expect(s.list([4, 3])).toEqual([3]);
  });
  it('unsubscribe stops notifications', () => {
    const s = new Selection(); const f = vi.fn(); const off = s.subscribe(1, f); off(); s.set([1]); expect(f).not.toHaveBeenCalled();
  });
});

describe('rangeKeys', () => {
  const order = [10, 11, 12, 13, 14];
  it('works in both directions and clamps', () => {
    expect(rangeKeys(order, 1, 3)).toEqual([11, 12, 13]);
    expect(rangeKeys(order, 3, 1)).toEqual([11, 12, 13]);
    expect(rangeKeys(order, 2, 99)).toEqual([12, 13, 14]);
    expect(rangeKeys(order, -1, 2)).toEqual([]);
  });
});

describe('moveIndices', () => {
  const L = ['a', 'b', 'c', 'd', 'e'];
  it('moves a block down', () => { expect(moveIndices(L, [0, 1], 4)).toEqual({ list: ['c', 'd', 'a', 'b', 'e'], indices: [2, 3] }); });
  it('moves non-contiguous rows up preserving relative order', () => { expect(moveIndices(L, [4, 2], 0)).toEqual({ list: ['c', 'e', 'a', 'b', 'd'], indices: [0, 1] }); });
  it('moves to the end', () => { expect(moveIndices(L, [1], 5)).toEqual({ list: ['a', 'c', 'd', 'e', 'b'], indices: [4] }); });
  it('no-op when dropped onto itself', () => { expect(moveIndices(L, [2], 2).list).toEqual(L); expect(moveIndices(L, [2], 3).list).toEqual(L); });
  it('handles duplicates by index', () => {
    const D = ['x', 'y', 'x', 'z'];
    expect(moveIndices(D, [2], 0)).toEqual({ list: ['x', 'x', 'y', 'z'], indices: [0] });
  });
});

describe('insertAt / sameList', () => {
  it('inserts at boundary', () => { expect(insertAt([1, 2, 3], 1, [9, 9])).toEqual([1, 9, 9, 2, 3]); expect(insertAt([1], 99, [2])).toEqual([1, 2]); });
  it('compares contents', () => { expect(sameList([1, 2], [1, 2])).toBe(true); expect(sameList([1, 2], [2, 1])).toBe(false); });
});
