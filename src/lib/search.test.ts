import { describe, expect, it } from 'vitest';
import type { Track } from '@/api/types';
import { computeOrder, filterOrder, nextSort, normalize, NO_SORT, queryTokens, sortOrder } from './search';

let nid = 1;
function T(p: Partial<Track>): Track {
  return {
    id: nid++, path: '', title: '', artist: '', albumArtist: '', album: '', albumId: 1, trackNo: null, discNo: null, year: null, genre: '',
    duration: 100, codec: 'FLAC', lossless: true, sampleRate: 44100, bitDepth: 16, channels: 2, bitrate: null, coverKey: null,
    rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null, playCount: 0, lastPlayed: null, addedAt: 0, loved: false, missing: false,
    ...p,
  };
}

const tracks = [
  T({ artist: 'Linkin Park', title: 'Papercut', album: 'Hybrid Theory', year: 2000, duration: 184, trackNo: 1 }),
  T({ artist: 'Кино', title: 'Звезда по имени Солнце', album: 'Звезда', year: 1989, duration: 225 }),
  T({ artist: 'Sigur Rós', title: 'Hoppípolla', album: 'Takk…', year: 2005, duration: 268 }),
  T({ artist: 'Ёлка', title: 'Прованс', album: 'Точки расставлены', year: 2011, duration: 200 }),
  T({ artist: 'Linkin Park', title: 'In the End', album: 'Hybrid Theory', year: 2000, duration: 216, trackNo: 8 }),
];
const byId = new Map(tracks.map((t) => [t.id, t]));
const get = (id: number) => byId.get(id);
const base = tracks.map((t) => t.id);

describe('normalize', () => {
  it('folds case and diacritics incl. Cyrillic ё', () => {
    expect(normalize('Sigur Rós')).toBe('sigur ros');
    expect(normalize('ЁЛКА')).toBe('елка');
    expect(normalize('Café')).toBe('cafe');
  });
  it('tokenizes queries', () => { expect(queryTokens('  Linkin   PARK ')).toEqual(['linkin', 'park']); expect(queryTokens('   ')).toEqual([]); });
});

describe('filterOrder', () => {
  it('returns all indices for empty query', () => { expect(filterOrder(base, '', get)).toEqual([0, 1, 2, 3, 4]); });
  it('matches artist/title/album/year, all tokens required', () => {
    expect(filterOrder(base, 'linkin end', get)).toEqual([4]);
    expect(filterOrder(base, 'hybrid', get)).toEqual([0, 4]);
    expect(filterOrder(base, '1989', get)).toEqual([1]);
    expect(filterOrder(base, 'кино солнце', get)).toEqual([1]);
  });
  it('is case/diacritics-insensitive', () => {
    expect(filterOrder(base, 'HOPPIPOLLA ros', get)).toEqual([2]);
    expect(filterOrder(base, 'елка', get)).toEqual([3]);
    expect(filterOrder(base, 'ЁЛКА', get)).toEqual([3]);
  });
  it('retries in the other keyboard layout when nothing matches', () => {
    expect(filterOrder(base, 'дштлшт', get)).toEqual([0, 4]); // "linkin" typed on ЙЦУКЕН
    expect(filterOrder(base, 'rbyj', get)).toEqual([1]); // «кино» typed on QWERTY
  });
  it('ignores punctuation and does not match across fields', () => {
    expect(filterOrder(base, 'takk', get)).toEqual([2]);
    expect(filterOrder(base, 'park papercut', get)).toEqual([0]);
    expect(filterOrder(base, 'parkpapercut', get)).toEqual([]);
  });
  it('keeps duplicates as distinct rows', () => { expect(filterOrder([base[0], base[1], base[0]], 'papercut', get)).toEqual([0, 2]); });
  it('drops unknown ids when filtering', () => { expect(filterOrder([999, base[0]], 'paper', get)).toEqual([1]); });
});

describe('sortOrder', () => {
  const all = [0, 1, 2, 3, 4];
  it('no sort keeps order', () => { expect(sortOrder(all, base, NO_SORT, get)).toBe(all); });
  it('sorts by duration both ways', () => {
    expect(sortOrder(all, base, { key: 'dur', dir: 1 }, get)).toEqual([0, 3, 4, 1, 2]);
    expect(sortOrder(all, base, { key: 'dur', dir: -1 }, get)).toEqual([2, 1, 4, 3, 0]);
  });
  it('sorts by artist then album/track, stable', () => {
    expect(sortOrder(all, base, { key: 'artist', dir: 1 }, get)).toEqual([0, 4, 2, 3, 1]); // latin < cyrillic; елка < кино
  });
  it('puts tracks missing from the library last (asc)', () => {
    expect(sortOrder([0, 1, 2], [999, base[1], base[0]], { key: 'artist', dir: 1 }, get)).toEqual([2, 1, 0]);
    expect(sortOrder([0, 1], [999, base[0]], { key: 'year', dir: 1 }, get)).toEqual([1, 0]);
  });
  it('puts untagged tracks (no artist / album / year) after the tagged ones in both directions', () => {
    const untagged = T({ title: '15 Third Eye' });
    const get2 = (id: number) => (id === untagged.id ? untagged : byId.get(id));
    const ids = [untagged.id, base[1], base[0]];
    expect(sortOrder([0, 1, 2], ids, { key: 'artist', dir: 1 }, get2)).toEqual([2, 1, 0]);
    expect(sortOrder([0, 1, 2], ids, { key: 'artist', dir: -1 }, get2)).toEqual([1, 2, 0]);
    expect(sortOrder([0, 1, 2], ids, { key: 'album', dir: 1 }, get2)).toEqual([2, 1, 0]);
    expect(sortOrder([0, 1, 2], ids, { key: 'album', dir: -1 }, get2)).toEqual([1, 2, 0]);
    expect(sortOrder([0, 1, 2], ids, { key: 'year', dir: 1 }, get2)).toEqual([1, 2, 0]);
    expect(sortOrder([0, 1, 2], ids, { key: 'year', dir: -1 }, get2)).toEqual([2, 1, 0]);
  });
  it('keeps album track order ascending even when sorting artist/album descending', () => {
    expect(sortOrder(all, base, { key: 'artist', dir: -1 }, get)).toEqual([1, 3, 2, 0, 4]);
    expect(sortOrder([0, 1], [base[4], base[0]], { key: 'album', dir: -1 }, get)).toEqual([1, 0]);
  });
  it('pos desc reverses', () => { expect(sortOrder(all, base, { key: 'pos', dir: -1 }, get)).toEqual([4, 3, 2, 1, 0]); });
  it('year sort is stable on ties', () => { expect(sortOrder(all, base, { key: 'year', dir: 1 }, get)).toEqual([1, 0, 4, 2, 3]); });
  it('computeOrder filters then sorts', () => { expect(computeOrder(base, 'linkin', { key: 'title', dir: 1 }, get)).toEqual([4, 0]); });
});

describe('nextSort', () => {
  it('cycles asc → desc → off', () => {
    const a = nextSort(NO_SORT, 'title'); expect(a).toEqual({ key: 'title', dir: 1 });
    const b = nextSort(a, 'title'); expect(b).toEqual({ key: 'title', dir: -1 });
    expect(nextSort(b, 'title')).toEqual(NO_SORT);
    expect(nextSort(b, 'year')).toEqual({ key: 'year', dir: 1 });
  });
  it('supports Shift+Click secondary sort', () => {
    const a = nextSort({ key: 'artist', dir: 1 }, 'dur', true);
    expect(a).toEqual({ key: 'artist', dir: 1, then: { key: 'dur', dir: 1 } });
    const b = nextSort(a, 'dur', true);
    expect(b).toEqual({ key: 'artist', dir: 1, then: { key: 'dur', dir: -1 } });
    expect(nextSort(b, 'dur', true)).toEqual({ key: 'artist', dir: 1 });
  });
});

describe('structured filter prefixes & secondary sort', () => {
  const extra = [
    T({ artist: 'A', title: 'One', year: 1995, codec: 'FLAC', lossless: true, bitDepth: 24, sampleRate: 96000, loved: true, playCount: 10, addedAt: 200 }),
    T({ artist: 'A', title: 'Two', year: 2005, codec: 'MP3', lossless: false, bitDepth: null, sampleRate: 44100, loved: false, playCount: 2, addedAt: 100 }),
    T({ artist: 'B', title: 'Three', year: 2015, codec: 'ALAC', lossless: true, bitDepth: 16, sampleRate: 44100, loved: true, playCount: 5, addedAt: 300 }),
  ];
  const m = new Map(extra.map((t) => [t.id, t]));
  const ids = extra.map((t) => t.id);
  const g = (id: number) => m.get(id);

  it('filters by is:loved, is:hires, is:lossless, is:lossy, codec:, year:', () => {
    expect(filterOrder(ids, 'is:loved', g)).toEqual([0, 2]);
    expect(filterOrder(ids, 'is:hires', g)).toEqual([0]);
    expect(filterOrder(ids, 'is:lossless', g)).toEqual([0, 2]);
    expect(filterOrder(ids, 'is:lossy', g)).toEqual([1]);
    expect(filterOrder(ids, 'codec:mp3', g)).toEqual([1]);
    expect(filterOrder(ids, 'year:1995', g)).toEqual([0]);
    expect(filterOrder(ids, 'year:1990-2006', g)).toEqual([0, 1]);
    expect(filterOrder(ids, 'is:loved three', g)).toEqual([2]);
  });

  it('sorts by plays / added / secondary key', () => {
    expect(sortOrder([0, 1, 2], ids, { key: 'plays', dir: -1 }, g)).toEqual([0, 2, 1]);
    expect(sortOrder([0, 1, 2], ids, { key: 'added', dir: -1 }, g)).toEqual([2, 0, 1]);
    expect(sortOrder([0, 1, 2], ids, { key: 'artist', dir: 1, then: { key: 'year', dir: -1 } }, g)).toEqual([1, 0, 2]);
  });
});
