import { describe, expect, it } from 'vitest';
import { artistTitle, formatBadge, formatTech, formatTime, formatTotal, tracksGen, tracksWord } from './format';

describe('format', () => {
  it('time', () => { expect(formatTime(187)).toBe('3:07'); expect(formatTime(3753)).toBe('1:02:33'); });
  it('tracksWord (nominative count)', () => {
    expect(tracksWord(1)).toBe('1 трек'); expect(tracksWord(22)).toBe('22 трека'); expect(tracksWord(112)).toBe('112 треков');
    expect(tracksWord(7842).replace(/\s/g, ' ')).toBe('7 842 трека');
  });
  it('genitive after «из / у всех»', () => {
    expect(tracksGen(7842).replace(/\s/g, ' ')).toBe('7 842 треков');
    expect(tracksGen(1)).toBe('1 трека');
    expect(tracksGen(0)).toBe('0 треков');
  });
  it('badge', () => {
    expect(formatBadge({ codec: 'FLAC', sampleRate: 96000, bitDepth: 24, bitrate: 2000, lossless: true })).toBe('FLAC 24/96');
    expect(formatBadge({ codec: 'FLAC', sampleRate: 44100, bitDepth: 16, bitrate: 900, lossless: true })).toBe('FLAC 16/44.1');
    expect(formatBadge({ codec: 'MP3', sampleRate: 44100, bitDepth: null, bitrate: 320, lossless: false })).toBe('MP3 320');
    // unreadable file (the scanner got no stream info)
    expect(formatBadge({ codec: 'FLAC', sampleRate: 0, bitDepth: null, bitrate: null, lossless: true })).toBe('FLAC');
    expect(formatTech({ codec: 'FLAC', sampleRate: 0, bitDepth: null, bitrate: null, lossless: true, channels: 2 })).toBe('FLAC · файл не читается');
  });
  it('total duration', () => { expect(formatTotal(41 * 60)).toBe('41 мин'); expect(formatTotal(258 * 60)).toBe('4 ч 18 мин'); });
  it('tech', () => { expect(formatTech({ codec: 'FLAC', sampleRate: 96000, bitDepth: 24, bitrate: 1, lossless: true, channels: 2 })).toBe('FLAC · 24 бит · 96 кГц · стерео'); });
});

describe('artistTitle', () => {
  it('joins artist and title, never leaves a bare dash for an untagged file', () => {
    expect(artistTitle({ artist: 'Muse', title: 'Uprising', path: 'E:\\m\\u.flac' })).toBe('Muse — Uprising');
    expect(artistTitle({ artist: '', title: 'gone', path: 'E:\\m\\gone.wav' })).toBe('gone');
    expect(artistTitle({ artist: '', title: '', path: 'E:\\m\\gone.wav' })).toBe('gone.wav');
  });
});
