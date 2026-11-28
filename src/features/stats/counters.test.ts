import { describe, expect, it } from 'vitest';
import type { Album, Track } from '@/api/types';
import { counterStats } from './counters';

const track = (id: number, o: Partial<Track>): Track => ({
  id, path: `C:/m/${id}.flac`, title: `T${id}`, artist: 'A', albumArtist: '', album: 'Alb', albumId: 1, trackNo: id, discNo: 1, year: 2000, genre: '',
  duration: 200, codec: 'FLAC', lossless: true, sampleRate: 44100, bitDepth: 16, channels: 2, bitrate: 900, coverKey: null,
  rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null, playCount: 0, lastPlayed: null, addedAt: 0, loved: false, missing: false, ...o,
});
const album = (id: number, title: string, artist: string): Album => ({ id, title, artist, year: 2000, coverKey: `a${id}`, trackIds: [] });

describe('counterStats', () => {
  it('is empty when nothing was ever counted', () => {
    const s = counterStats([track(1, {}), track(2, {})], new Map());
    expect(s).toMatchObject({ plays: 0, seconds: 0, tracks: 0, artists: 0, albums: 0, topTracks: [], topAlbums: [], topArtists: [] });
  });

  it('sums the counters and ranks tracks, albums and artists', () => {
    const tracks = [
      track(1, { playCount: 5, duration: 100 }),
      track(2, { playCount: 1, duration: 300 }),
      track(3, { playCount: 7, artist: 'B', album: 'Other', albumId: 2, coverKey: 'c3' }),
      track(4, { playCount: 0, artist: 'C', albumId: 3 }),
      track(5, { playCount: 2, artist: 'Feat', albumArtist: 'B', albumId: 2 }),
    ];
    const s = counterStats(tracks, new Map([[1, album(1, 'Alb', 'A')], [2, album(2, 'Other', 'B')]]));
    expect(s.plays).toBe(15);
    expect(s.seconds).toBe(5 * 100 + 300 + 7 * 200 + 2 * 200);
    expect([s.tracks, s.artists, s.albums]).toEqual([4, 2, 2]);
    expect(s.topTracks.map((e) => [e.trackId, e.plays])).toEqual([[3, 7], [1, 5], [5, 2], [2, 1]]);
    expect(s.topAlbums.map((e) => [e.title, e.subtitle, e.plays, e.coverKey])).toEqual([['Other', 'B', 9, 'a2'], ['Alb', 'A', 6, 'a1']]);
    // album artist wins over the track artist; the picture is the most played track's cover
    expect(s.topArtists.map((e) => [e.title, e.plays, e.coverKey, e.albumId])).toEqual([['B', 9, 'c3', 2], ['A', 6, null, 1]]);
    expect(s.topArtists[0]).not.toHaveProperty('best');
  });

  it('keeps only the top N', () => {
    const tracks = Array.from({ length: 30 }, (_, i) => track(i + 1, { playCount: i + 1 }));
    const s = counterStats(tracks, new Map(), 8);
    expect(s.topTracks).toHaveLength(8);
    expect(s.topTracks[0].plays).toBe(30);
    expect(s.tracks).toBe(30);
  });
});
