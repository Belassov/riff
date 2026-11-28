import { describe, expect, it } from 'vitest';
import type { DuplicateGroup, Playlist } from '@/api/types';
import { planSwap, playlistUsage } from './actions';

const g = (...ids: number[]): DuplicateGroup => ({ tracks: ids.map((id) => ({ id, fileSize: 0 })) });
const pl = (id: string, trackIds: number[], kind: Playlist['kind'] = 'normal'): Playlist => ({ id, name: id.toUpperCase(), kind, trackIds });

describe('planSwap (duplicates → playlists)', () => {
  // group A: 10 best, 11 and 12 worse; group B: 20 best, 21 worse
  const groups = [g(10, 11, 12), g(20, 21)];

  it('replaces worse copies in place, keeps everything else', () => {
    const plan = planSwap(groups, [pl('a', [1, 11, 2, 21, 3])]);
    expect(plan).toEqual([{ id: 'a', name: 'A', after: [1, 10, 2, 20, 3], replaced: 2 }]);
  });

  it('drops the worse copy when the best is already there (before or after it)', () => {
    expect(planSwap(groups, [pl('a', [10, 1, 11])])[0].after).toEqual([10, 1]);
    expect(planSwap(groups, [pl('a', [11, 1, 10])])[0].after).toEqual([1, 10]);
    // two worse copies of the same recording → one best copy, at the first position
    const p = planSwap(groups, [pl('a', [12, 5, 11])])[0];
    expect(p.after).toEqual([10, 5]);
    expect(p.replaced).toBe(2);
  });

  it('leaves user repeats of other tracks and untouched playlists alone', () => {
    const plan = planSwap(groups, [pl('a', [7, 7, 21, 7]), pl('b', [1, 2, 10, 20]), pl('auto', [11], 'auto')]);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ id: 'a', after: [7, 7, 20, 7], replaced: 1 });
  });

  it('nothing to do', () => {
    expect(planSwap([], [pl('a', [1, 2])])).toEqual([]);
    expect(planSwap([g(1)], [pl('a', [1, 2])])).toEqual([]);
  });

  it('counts playlist usage once per playlist', () => {
    const use = playlistUsage([pl('a', [1, 1, 2]), pl('b', [1]), pl('auto', [1, 2, 3], 'auto')]);
    expect(use.get(1)).toBe(2);
    expect(use.get(2)).toBe(1);
    expect(use.get(3)).toBeUndefined();
  });
});
