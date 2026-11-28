import { describe, expect, it } from 'vitest';
import type { LibrarySnapshot, Track } from '@/api/types';
import { mergeExternalTracks, useLibrary } from './library';

function T(id: number, p: Partial<Track> = {}): Track {
  return {
    id, path: id < 0 ? `spotify:track:x${-id}` : `x${id}`, title: `t${id}`, artist: 'A', albumArtist: 'A', album: 'Al', albumId: id < 0 ? -100 : 1,
    trackNo: 1, discNo: 1, year: 2000, genre: '', duration: 100, codec: id < 0 ? 'Spotify' : 'FLAC', lossless: id > 0, sampleRate: 44100,
    bitDepth: null, channels: 2, bitrate: 320, coverKey: null, rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null,
    playCount: 0, lastPlayed: null, addedAt: 0, loved: false, missing: false, ...p,
  };
}
const snap = (tracks: Track[]): LibrarySnapshot => structuredClone({ tracks, albums: [{ id: 1, title: 'Al', artist: 'A', year: 2000, coverKey: null, trackIds: tracks.map((t) => t.id) }], roots: [] });

describe('mergeExternalTracks (Spotify tracks in the library store)', () => {
  it('adds negative-id tracks without touching allIds and keeps them across apply()', () => {
    useLibrary.getState().apply(snap([T(1), T(2)]));
    const v0 = useLibrary.getState().version;
    mergeExternalTracks([T(-1), T(-2)]);
    const s = useLibrary.getState();
    expect(s.tracks.get(-1)?.codec).toBe('Spotify');
    expect(s.allIds).toEqual([1, 2]);
    expect(s.version).toBe(v0 + 1);

    // Same content again → no-op (no version bump, same object).
    const obj = s.tracks.get(-2);
    mergeExternalTracks([T(-2)]);
    expect(useLibrary.getState().version).toBe(v0 + 1);
    expect(useLibrary.getState().tracks.get(-2)).toBe(obj);

    // A library rescan re-sends the snapshot: Spotify tracks survive.
    useLibrary.getState().apply(snap([T(1), T(2), T(3)]));
    const s2 = useLibrary.getState();
    expect(s2.tracks.get(-1)).toBeDefined();
    expect(s2.tracks.size).toBe(5);
    expect(s2.allIds).toEqual([1, 2, 3]);

    // Identical snapshot after that is still a no-op.
    const v = s2.version;
    useLibrary.getState().apply(snap([T(1), T(2), T(3)]));
    expect(useLibrary.getState().version).toBe(v);
  });
});
