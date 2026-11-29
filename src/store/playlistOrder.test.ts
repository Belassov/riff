import { describe, expect, it } from 'vitest';
import { withOrder } from './playlists';

const pl = (...ids: string[]) => ids.map((id) => ({ id }));

describe('withOrder (a late backend list keeps the newer local order)', () => {
  it('sorts by the pending order', () => {
    expect(withOrder(pl('all', 'a', 'b', 'new'), ['all', 'new', 'a', 'b']).map((p) => p.id)).toEqual(['all', 'new', 'a', 'b']);
  });
  it('playlists missing from the order stay after the known ones, in backend order', () => {
    expect(withOrder(pl('all', 'x', 'a', 'y'), ['all', 'a']).map((p) => p.id)).toEqual(['all', 'a', 'x', 'y']);
  });
  it('ids in the order that are gone are ignored', () => {
    expect(withOrder(pl('all', 'b'), ['all', 'gone', 'b']).map((p) => p.id)).toEqual(['all', 'b']);
  });
});
