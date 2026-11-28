import { describe, expect, it } from 'vitest';
import type { Track } from './types';
import { fakeSimilar, radioName } from './mockSimilar';

/** 12 artists × 2 albums × 6 tracks. */
function library(): Track[] {
  const tracks: Track[] = [];
  let id = 1;
  for (let a = 0; a < 12; a++) for (let al = 0; al < 2; al++) for (let t = 0; t < 6; t++) {
    tracks.push({
      id, path: `x${id}`, title: `T${id}`, artist: `Artist ${a}`, albumArtist: `Artist ${a}`, album: `Album ${a}-${al}`, albumId: a * 2 + al + 1,
      trackNo: t + 1, discNo: 1, year: 1990 + a * 2, genre: 'Rock', duration: 200, codec: 'FLAC', lossless: true, sampleRate: 44100, bitDepth: 16,
      channels: 2, bitrate: 900, coverKey: null, rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null, playCount: 0,
      lastPlayed: null, addedAt: 0, loved: false, missing: id === 30,
    });
    id++;
  }
  return tracks;
}

describe('fakeSimilar (mock radio)', () => {
  const lib = library();
  const byId = new Map(lib.map((t) => [t.id, t]));

  it('returns n distinct tracks without the seed, excluded or missing ones', () => {
    const got = fakeSimilar(lib, [5], 49, [6, 7]);
    expect(got).toHaveLength(49);
    expect(new Set(got).size).toBe(49);
    for (const bad of [5, 6, 7, 30]) expect(got).not.toContain(bad);
  });

  it('keeps the diversity rules of the real backend', () => {
    for (const seed of [1, 40, 77, 120]) {
      const seq = [seed, ...fakeSimilar(lib, [seed], 40)].map((id) => byId.get(id)!);
      for (let i = 1; i < seq.length; i++) expect(seq[i].albumId).not.toBe(seq[i - 1].albumId);
      for (let i = 2; i < seq.length; i++) expect(seq[i].artist === seq[i - 1].artist && seq[i].artist === seq[i - 2].artist).toBe(false);
    }
  });

  it('handles empty input', () => {
    expect(fakeSimilar(lib, [], 10)).toEqual([]);
    expect(fakeSimilar(lib, [99999], 10)).toEqual([]);
    expect(fakeSimilar(lib, [1], 0)).toEqual([]);
  });

  it('marks a continued context once', () => {
    expect(radioName('Nu-Metal')).toBe('Nu-Metal → радио');
    expect(radioName('Nu-Metal → радио')).toBe('Nu-Metal → радио');
  });
});
