import { describe, expect, it } from 'vitest';
import type { AnalyzeProgress } from '@/api/types';
import { fmtNum } from '@/i18n';
import { analyzeLine, overall, stableAnalyzeLine } from './analyzeLine';

const p = (o: Partial<AnalyzeProgress>): AnalyzeProgress => ({ running: true, done: 0, total: 0, currentAlbum: null, phase: 'tracks', spectraDone: 0, spectraTotal: 0, curves: 0, loudnessDone: 0, loudnessTotal: 0, ...o });
const num = (v: number) => fmtNum(v);

describe('analyzeLine', () => {
  it('is silent when nothing runs', () => {
    expect(analyzeLine(null)).toBeNull();
    expect(analyzeLine(p({ running: false, phase: 'idle', done: 955, total: 4333 }))).toBeNull();
  });

  it('one counter with the right word form', () => {
    expect(analyzeLine(p({ done: 1234, total: 4333, currentAlbum: 'Muse — Absolution' }))).toMatchObject({ text: `Анализ звука: ${num(1234)} из ${num(4333)} треков`, phase: 'громкость и спектр', album: 'Muse — Absolution' });
    expect(analyzeLine(p({ done: 0, total: 1 }))!.text).toBe('Анализ звука: 0 из 1 трека');
    expect(analyzeLine(p({ done: 3, total: 21 }))!.text).toBe('Анализ звука: 3 из 21 трека');
    expect(analyzeLine(p({ done: 3, total: 12 }))!.text).toBe('Анализ звука: 3 из 12 треков');
  });

  it('never shows more done than total, or junk numbers', () => {
    expect(analyzeLine(p({ done: 50, total: 40 }))).toMatchObject({ done: 40, total: 40, frac: 1 });
    expect(overall({ done: -5, total: Number.NaN, spectraDone: 0, spectraTotal: 0 })).toEqual({ done: 0, total: 0 });
    expect(analyzeLine(p({ done: 0, total: 0 }))).toMatchObject({ text: 'Анализ звука: подготовка', frac: null });
  });

  it('falls back to the spectra counters when the main pair has nothing left', () => {
    // every track has ReplayGain tags (nothing to measure for loudness), spectra still pending
    expect(overall({ done: 0, total: 0, spectraDone: 10, spectraTotal: 4333 })).toEqual({ done: 10, total: 4333 });
    expect(overall({ done: 955, total: 955, spectraDone: 2000, spectraTotal: 4333 })).toEqual({ done: 2000, total: 4333 });
    // a coherent overall pair wins
    expect(overall({ done: 100, total: 4333, spectraDone: 90, spectraTotal: 4333 })).toEqual({ done: 100, total: 4333 });
  });

  it('shows the overall pair of the 0.2 contract, not the loudness detail', () => {
    // 4 333 tracks, 955 without ReplayGain tags: loudness is done long before the spectra — one counter all the way
    const line = analyzeLine(p({ done: 2000, total: 4333, spectraDone: 2000, spectraTotal: 4333, loudnessDone: 955, loudnessTotal: 955 }))!;
    expect([line.done, line.total]).toEqual([2000, 4333]);
    expect(line.text).not.toContain('955');
  });

  it('the curve pass has its own line and no fraction', () => {
    expect(analyzeLine(p({ phase: 'curves', done: 4333, total: 4333 }))).toMatchObject({ text: 'Анализ звука: расчёт кривых Авто-EQ', frac: null });
    expect(analyzeLine(p({ running: false, phase: 'curves' }))).not.toBeNull();
  });

  it('the count does not run backwards inside one pass', () => {
    const line = stableAnalyzeLine();
    expect(line(p({ done: 10, total: 100 }))!.done).toBe(10);
    expect(line(p({ done: 12, total: 100 }))!.done).toBe(12);
    const late = line(p({ done: 11, total: 100 }))!;
    expect([late.done, late.text]).toEqual([12, 'Анализ звука: 12 из 100 треков']);
    // a new pass (other total) starts over, and so does the end of a pass
    expect(line(p({ done: 1, total: 50 }))!.done).toBe(1);
    expect(line(p({ running: false, phase: 'idle' }))).toBeNull();
    expect(line(p({ done: 2, total: 50 }))!.done).toBe(2);
  });
});
