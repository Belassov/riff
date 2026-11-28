import { describe, expect, it } from 'vitest';
import { formatBadge, formatTech, formatTime, plural, pluralGen, tracksDone, tracksGen, tracksWord } from './format';

describe('format', () => {
  it('time', () => { expect(formatTime(187)).toBe('3:07'); expect(formatTime(3753)).toBe('1:02:33'); });
  it('plural', () => { expect(plural(1, ['трек', 'трека', 'треков'])).toBe('трек'); expect(plural(3, ['трек', 'трека', 'треков'])).toBe('трека'); expect(plural(11, ['трек', 'трека', 'треков'])).toBe('треков'); });
  it('tracksWord (nominative count)', () => {
    expect(tracksWord(1)).toBe('1 трек'); expect(tracksWord(22)).toBe('22 трека'); expect(tracksWord(112)).toBe('112 треков');
    expect(tracksWord(7842).replace(/\s/g, ' ')).toBe('7 842 трека');
  });
  it('genitive after «из / у всех»', () => {
    expect(pluralGen(1, ['трека', 'треков'])).toBe('трека');
    expect(pluralGen(21, ['трека', 'треков'])).toBe('трека');
    expect(pluralGen(11, ['трека', 'треков'])).toBe('треков');
    expect(pluralGen(2, ['трека', 'треков'])).toBe('треков');
    expect(pluralGen(111, ['трека', 'треков'])).toBe('треков');
    expect(tracksGen(7842).replace(/\s/g, ' ')).toBe('7 842 треков');
    expect(tracksGen(1)).toBe('1 трека');
    expect(tracksGen(0)).toBe('0 треков');
  });
  it('participle agreement', () => {
    expect(tracksDone(1, 'убран', 'убрано')).toBe('1 трек убран');
    expect(tracksDone(2, 'убран', 'убрано')).toBe('2 трека убрано');
    expect(tracksDone(5, 'добавлен', 'добавлено')).toBe('5 треков добавлено');
    expect(tracksDone(21, 'убран', 'убрано')).toBe('21 трек убран');
    expect(tracksDone(11, 'убран', 'убрано')).toBe('11 треков убрано');
  });
  it('badge', () => {
    expect(formatBadge({ codec: 'FLAC', sampleRate: 96000, bitDepth: 24, bitrate: 2000, lossless: true })).toBe('FLAC 24/96');
    expect(formatBadge({ codec: 'FLAC', sampleRate: 44100, bitDepth: 16, bitrate: 900, lossless: true })).toBe('FLAC 16/44.1');
    expect(formatBadge({ codec: 'MP3', sampleRate: 44100, bitDepth: null, bitrate: 320, lossless: false })).toBe('MP3 320');
    // unreadable file (the scanner got no stream info)
    expect(formatBadge({ codec: 'FLAC', sampleRate: 0, bitDepth: null, bitrate: null, lossless: true })).toBe('FLAC');
    expect(formatTech({ codec: 'FLAC', sampleRate: 0, bitDepth: null, bitrate: null, lossless: true, channels: 2 })).toBe('FLAC · файл не читается');
  });
  it('tech', () => { expect(formatTech({ codec: 'FLAC', sampleRate: 96000, bitDepth: 24, bitrate: 1, lossless: true, channels: 2 })).toBe('FLAC · 24 бит · 96 кГц · стерео'); });
});
