import { describe, expect, it } from 'vitest';
import type { AlbumAutoEq } from '@/api/types';
import { effectiveCurve, explainLine, localDb, scaleCurve } from './autoEq';
import { defaults, migrateAutoEq, type UiSettings } from './settings';

const info = (over: Partial<AlbumAutoEq> = {}): AlbumAutoEq => ({
  albumId: 1, auto: { bandsDb: [0, -2, -1.5, 0, 0, 0, 0, 0, 1, 0], preampDb: -1 }, override: null, effective: null,
  deviationDb: [], reasons: [], reference: '', bandLimitHz: null, tracksAnalyzed: 10, tracksTotal: 10, ...over,
});

describe('auto-EQ settings migration', () => {
  const run = (saved: Record<string, unknown> | null) => {
    const merged = { ...defaults, ...(saved ?? {}) } as UiSettings & { autoEq?: unknown };
    migrateAutoEq(merged, saved);
    return merged;
  };
  it('maps the old boolean', () => {
    expect(run({ autoEq: true }).autoEqMode).toBe('playlist');
    expect(run({ autoEq: false }).autoEqMode).toBe('off');
    expect('autoEq' in run({ autoEq: true })).toBe(false);
  });
  it('keeps a new mode and sanitizes strength', () => {
    expect(run({ autoEq: true, autoEqMode: 'album' }).autoEqMode).toBe('album');
    expect(run({ autoEqMode: 'bogus' }).autoEqMode).toBe(defaults.autoEqMode);
    expect(run({ autoEqStrength: 3 }).autoEqStrength).toBe(1);
    expect(run({ autoEqStrength: 'x' }).autoEqStrength).toBe(0.6);
    expect(run(null).autoEqMode).toBe('playlist');
  });
});

describe('effective album curve', () => {
  it('scales the auto curve by strength', () => {
    expect(effectiveCurve(info(), 0.5)).toEqual(scaleCurve(info().auto!, 0.5));
    expect(effectiveCurve(info(), 0.5)!.bandsDb[1]).toBe(-1);
    expect(effectiveCurve(info(), 0)).toBeNull();
  });
  it('honours overrides and flat curves', () => {
    expect(effectiveCurve(info({ override: { kind: 'off' } }), 1)).toBeNull();
    expect(effectiveCurve(info({ override: { kind: 'curve', bandsDb: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], preampDb: -1 } }), 0.3)!.bandsDb[0]).toBe(1);
    expect(effectiveCurve(info({ auto: { bandsDb: Array(10).fill(0), preampDb: 0 } }), 1)).toBeNull();
    expect(effectiveCurve(info({ auto: null }), 1)).toBeNull();
  });
});

describe('reason wording', () => {
  it('writes the unit in Russian (the backend says dB)', () => {
    expect(localDb('гулкий низ (+4.5 dB)')).toBe('гулкий низ (+4.5 дБ)');
    expect(localDb('провал середины (−4.6dB), яркий верх (+3 dB)')).toBe('провал середины (−4.6 дБ), яркий верх (+3 дБ)');
    expect(localDb('тональный баланс в норме')).toBe('тональный баланс в норме');
    expect(explainLine(info({ reasons: ['мало присутствия (−4.3 dB)'], reference: 'вся библиотека' }))).toBe('мало присутствия (−4.3 дБ) · эталон: вся библиотека');
  });
});
