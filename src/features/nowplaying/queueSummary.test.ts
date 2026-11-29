import { afterEach, describe, expect, it } from 'vitest';
import { applyLanguage } from '@/i18n';
import { queueSummary } from './queueSummary';

describe('queue tab summary', () => {
  afterEach(() => applyLanguage('en'));

  it('counts repeats, external IDs and unresolved entries, summing only known durations', async () => {
    await applyLanguage('ru');
    const tracks = new Map([[1, { duration: 600 }], [-4, { duration: 1020 }]]);
    expect(queueSummary([1, -4, 1, 99], tracks)).toBe('· 4 · 37 мин');
  });

  it('rounds once after summing, and formats hours and minutes in the active language', async () => {
    await applyLanguage('en');
    expect(queueSummary([1, 1], new Map([[1, { duration: 1818 }]]))).toBe('· 2 · 1 h 1 min');
    expect(queueSummary([], new Map())).toBe('');
  });
});
