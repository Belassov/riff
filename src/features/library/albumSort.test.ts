import { describe, expect, it } from 'vitest';
import type { Album, Track } from '@/api/types';
import { sortAlbums } from './albumSort';

const album = (id: number, title: string, year: number | null, trackIds: number[]): Album =>
  ({ id, title, artist: 'A', year, trackIds, coverKey: null } as unknown as Album);
const tracks = new Map<number, Partial<Track>>([
  [1, { addedAt: 10, playCount: 1 }], [2, { addedAt: 50, playCount: 0 }],
  [3, { addedAt: 30, playCount: 5 }], [4, { addedAt: 20, playCount: 5 }],
  [5, { addedAt: 5, playCount: 0 }],
]);
const get = (id: number) => tracks.get(id) as Track | undefined;
// library order: a, b, c, d
const a = album(1, 'Zeta', 2001, [1, 2]), b = album(2, 'alpha', null, [3]), c = album(3, 'Beta', 2010, [4]), d = album(4, 'Ägypten', 2001, [5]);
const list = [a, b, c, d];
const ids = (x: Album[]) => x.map((al) => al.id);

describe('sortAlbums', () => {
  it('artist = library order, the same array', () => {
    expect(sortAlbums(list, 'artist', get)).toBe(list);
    expect(sortAlbums(list, 'nonsense' as never, get)).toBe(list);
  });
  it('year: newest first, no year last, ties keep library order', () => {
    expect(ids(sortAlbums(list, 'year', get))).toEqual([3, 1, 4, 2]);
  });
  it('added: newest file of the album first', () => {
    expect(ids(sortAlbums(list, 'added', get))).toEqual([1, 2, 3, 4]);
  });
  it('plays: sum of the play counts, ties keep library order', () => {
    expect(ids(sortAlbums(list, 'plays', get))).toEqual([2, 3, 1, 4]);
  });
  it('title: A→Z, case- and accent-insensitive', () => {
    expect(ids(sortAlbums(list, 'title', get))).toEqual([4, 2, 3, 1]);
  });
});
