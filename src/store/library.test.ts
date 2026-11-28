import { describe, expect, it } from 'vitest';
import type { Album, LibrarySnapshot, Track } from '@/api/types';
import { applyLibraryPatch, useLibrary } from './library';
import { resolvePlaylistIds, topBy } from './playlists';

function T(id: number, p: Partial<Track> = {}): Track {
  return {
    id, path: `x${id}`, title: `t${id}`, artist: 'A', albumArtist: 'A', album: 'Al', albumId: 1, trackNo: id, discNo: 1, year: 2000, genre: '',
    duration: 100, codec: 'FLAC', lossless: true, sampleRate: 44100, bitDepth: 16, channels: 2, bitrate: null, coverKey: null,
    rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null, playCount: 0, lastPlayed: null, addedAt: id, loved: false, missing: false,
    ...p,
  };
}
const album = (id: number, trackIds: number[], p: Partial<Album> = {}): Album => ({ id, title: `al${id}`, artist: 'A', year: 2000, coverKey: null, trackIds, ...p });
const snap = (tracks: Track[], albums: Album[]): LibrarySnapshot => structuredClone({ tracks, albums, roots: ['E:\\m'] });

describe('library apply', () => {
  it('reuses unchanged objects and skips identical snapshots', () => {
    const tracks = [T(1), T(2), T(3, { albumId: 2 })];
    const albums = [album(1, [1, 2]), album(2, [3], { artist: 'B' })];
    const lib = useLibrary.getState();
    lib.apply(snap(tracks, albums));
    const s1 = useLibrary.getState();
    expect(s1.allIds).toEqual([1, 2, 3]);

    lib.apply(snap(tracks, albums)); // fresh objects, same content
    const s2 = useLibrary.getState();
    expect(s2.version).toBe(s1.version);
    expect(s2.tracks).toBe(s1.tracks);

    tracks[1] = T(2, { playCount: 5 }); // play statistics only → statsVersion, not version
    lib.apply(snap(tracks, albums));
    const sStats = useLibrary.getState();
    expect(sStats.version).toBe(s1.version);
    expect(sStats.statsVersion).toBe(s1.statsVersion + 1);
    expect(sStats.tracks.get(2)?.playCount).toBe(5);

    tracks[1] = T(2, { playCount: 5, title: 'renamed' });
    lib.apply(snap(tracks, albums));
    const s3 = useLibrary.getState();
    expect(s3.version).toBe(s1.version + 1);
    expect(s3.tracks.get(1)).toBe(s1.tracks.get(1));
    expect(s3.tracks.get(2)).not.toBe(s1.tracks.get(2));
    expect(s3.albumList).toBe(s1.albumList); // albums untouched → no re-sort
    expect(s3.allIds).toBe(s1.allIds);
  });
});

describe('library:patch', () => {
  it('computed ReplayGain (background analysis, one patch per album) does not bump `version`', () => {
    const lib = useLibrary.getState();
    lib.apply(snap([T(11), T(12), T(13, { albumId: 2 })], [album(1, [11, 12]), album(2, [13])]));
    const s0 = useLibrary.getState();
    const untouched = s0.tracks.get(13);

    applyLibraryPatch([T(11, { rgTrackGain: -6.5, rgTrackPeak: 0.98, rgAlbumGain: -7 }), T(12, { rgTrackGain: -5, rgAlbumGain: -7 })]);
    const s1 = useLibrary.getState();
    expect([s1.version, s1.statsVersion, s1.gainVersion]).toEqual([s0.version, s0.statsVersion, s0.gainVersion + 1]);
    expect(s1.tracks.get(11)?.rgTrackGain).toBe(-6.5);
    expect(s1.tracks.get(13)).toBe(untouched); // other rows keep their objects → no re-render
    expect(s1.allIds).toBe(s0.allIds);

    applyLibraryPatch([T(11, { rgTrackGain: -6.5, rgTrackPeak: 0.98, rgAlbumGain: -7 })]); // nothing new → nothing happens
    expect(useLibrary.getState()).toBe(s1);

    applyLibraryPatch([T(12, { rgTrackGain: -5, rgAlbumGain: -7, playCount: 3 })]); // a play: statistics only
    const s2 = useLibrary.getState();
    expect([s2.version, s2.statsVersion, s2.gainVersion]).toEqual([s1.version, s1.statsVersion + 1, s1.gainVersion]);

    applyLibraryPatch([T(12, { rgTrackGain: -5, rgAlbumGain: -7, playCount: 3, loved: true })]); // ♥ changes lists → version
    const s3 = useLibrary.getState();
    expect(s3.version).toBe(s2.version + 1);
  });
});

describe('auto playlists', () => {
  it('topBy picks the k best, ties in input order, skips zeros', () => {
    const score: Record<number, number> = { 1: 5, 2: 0, 3: 9, 4: 5, 5: 1 };
    expect(topBy([1, 2, 3, 4, 5], (id) => score[id], 3)).toEqual([3, 1, 4]);
    expect(topBy([1, 2, 3], (id) => score[id], 10)).toEqual([3, 1]);
  });
  it('resolves rules from the library', () => {
    const tracks = [T(1, { playCount: 3, loved: true }), T(2, { bitDepth: 24, sampleRate: 96000 }), T(3, { playCount: 7 })];
    useLibrary.getState().apply(snap(tracks, [album(1, [1, 2, 3])]));
    const auto = (rule: string) => resolvePlaylistIds({ id: rule, name: rule, kind: 'auto', rule, trackIds: [] });
    expect(auto('all')).toEqual([1, 2, 3]);
    expect(auto('hires')).toEqual([2]);
    expect(auto('most-played')).toEqual([3, 1]);
    expect(auto('recent')).toEqual([3, 2, 1]);
    expect(auto('loved')).toEqual([1]);
  });
});
