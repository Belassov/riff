import { describe, expect, it } from 'vitest';
import { formatBadge, formatTech, formatTime, plural } from './format';

describe('format', () => {
  it('time', () => { expect(formatTime(187)).toBe('3:07'); expect(formatTime(3753)).toBe('1:02:33'); });
  it('plural', () => { expect(plural(1, ['трек', 'трека', 'треков'])).toBe('трек'); expect(plural(3, ['трек', 'трека', 'треков'])).toBe('трека'); expect(plural(11, ['трек', 'трека', 'треков'])).toBe('треков'); });
  it('badge', () => {
    expect(formatBadge({ codec: 'FLAC', sampleRate: 96000, bitDepth: 24, bitrate: 2000, lossless: true })).toBe('FLAC 24/96');
    expect(formatBadge({ codec: 'FLAC', sampleRate: 44100, bitDepth: 16, bitrate: 900, lossless: true })).toBe('FLAC 16/44.1');
    expect(formatBadge({ codec: 'MP3', sampleRate: 44100, bitDepth: null, bitrate: 320, lossless: false })).toBe('MP3 320');
  });
  it('tech', () => { expect(formatTech({ codec: 'FLAC', sampleRate: 96000, bitDepth: 24, bitrate: 1, lossless: true, channels: 2 })).toBe('FLAC · 24 бит · 96 кГц · стерео'); });
});
