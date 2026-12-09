import { describe, expect, it } from 'vitest';
import type { Track } from '@/api/types';
import {
  conditionReady, emptyRule, evaluateSmart, isSmartRule, parseSmartRule, sanitizeRule, serializeSmartRule, smartClockStamp, smartUsesClock, smartUsesStats,
  type SmartCondition, type SmartRule,
} from './evaluate';
import { conditionFor, TEMPLATES } from './rules';

const NOW = Date.UTC(2026, 10, 28, 12);
const DAY = 86400_000;

function track(id: number, p: Partial<Track>): Track {
  return {
    id, path: `E:\\music\\${p.artist ?? 'A'}\\${id}.flac`, title: `T${id}`, artist: 'A', albumArtist: 'A', album: 'Alb', albumId: 1, trackNo: id, discNo: 1,
    year: 2000, genre: 'Rock', duration: 200, codec: 'FLAC', lossless: true, sampleRate: 44100, bitDepth: 16, channels: 2, bitrate: 900, coverKey: null,
    rgTrackGain: null, rgAlbumGain: null, rgTrackPeak: null, rgAlbumPeak: null, playCount: 0, lastPlayed: null, addedAt: NOW - 400 * DAY, loved: false, missing: false, ...p,
  };
}

const LIB: Track[] = [
  track(1, { title: 'Papercut', artist: 'Linkin Park', album: 'Hybrid Theory', year: 2000, playCount: 12, lastPlayed: NOW - 2 * DAY, loved: true, sampleRate: 96000, bitDepth: 24 }),
  track(2, { title: 'Crawling', artist: 'Linkin Park', album: 'Hybrid Theory', year: 2000, playCount: 0, duration: 209 }),
  track(3, { title: 'My Own Summer', artist: 'Deftones', album: 'Around the Fur', year: 1997, playCount: 3, lastPlayed: NOW - 200 * DAY, genre: 'Alternative Metal' }),
  track(4, { title: 'Block Rockin’ Beats', artist: 'The Chemical Brothers', album: 'Dig Your Own Hole', year: 1997, codec: 'MP3', lossless: false, bitDepth: null, bitrate: 320, duration: 313, playCount: 1, lastPlayed: NOW - 500 * DAY, loved: true }),
  track(5, { title: 'Группа крови', artist: 'Кино', album: 'Группа крови', year: null, playCount: 7, lastPlayed: NOW - 20 * DAY, addedAt: NOW - 5 * DAY, duration: 285, path: 'E:\\music\\Кино\\Группа крови\\01.flac' }),
  track(6, { title: 'DSD Thing', artist: 'Audiophile', album: 'Test', year: 2015, codec: 'DSD64', sampleRate: 2822400, bitDepth: 1, duration: 600 }),
];
const byId = new Map(LIB.map((t) => [t.id, t]));
const get = (id: number) => byId.get(id);
const IDS = LIB.map((t) => t.id);
const run = (rule: Partial<SmartRule>) => evaluateSmart({ ...emptyRule(), ...rule }, IDS, get, NOW);
const one = (c: SmartCondition) => run({ conditions: [c] });

describe('evaluateSmart — conditions', () => {
  it('no conditions = every track in library order', () => {
    expect(run({})).toEqual(IDS);
    expect(run({ match: 'any' })).toEqual(IDS);
  });

  it('text operators are case-insensitive', () => {
    expect(one({ field: 'artist', op: 'contains', value: 'linkin' })).toEqual([1, 2]);
    expect(one({ field: 'artist', op: 'notContains', value: 'LINKIN' })).toEqual([3, 4, 5, 6]);
    expect(one({ field: 'artist', op: 'is', value: ' deftones ' })).toEqual([3]);
    expect(one({ field: 'artist', op: 'isNot', value: 'Deftones' })).toEqual([1, 2, 4, 5, 6]);
    expect(one({ field: 'title', op: 'startsWith', value: 'группа' })).toEqual([5]);
    expect(one({ field: 'genre', op: 'contains', value: 'metal' })).toEqual([3]);
    expect(one({ field: 'codec', op: 'is', value: 'mp3' })).toEqual([4]);
    expect(one({ field: 'path', op: 'contains', value: '\\кино\\' })).toEqual([5]);
    expect(one({ field: 'album', op: 'contains', value: 'hybrid' })).toEqual([1, 2]);
    expect(one({ field: 'albumArtist', op: 'is', value: 'a' })).toEqual(IDS);
  });

  it('numbers use UI units; missing values only match «не равно»', () => {
    expect(one({ field: 'year', op: 'is', value: 1997 })).toEqual([3, 4]);
    expect(one({ field: 'year', op: 'gt', value: 2000 })).toEqual([6]);
    expect(one({ field: 'year', op: 'lt', value: 2000 })).toEqual([3, 4]);
    expect(one({ field: 'year', op: 'between', value: 2015, value2: 1998 })).toEqual([1, 2, 6]); // bounds in any order, inclusive
    expect(one({ field: 'year', op: 'isNot', value: 2000 })).toEqual([3, 4, 5, 6]); // 5 has no year
    expect(one({ field: 'playCount', op: 'is', value: 0 })).toEqual([2, 6]);
    expect(one({ field: 'playCount', op: 'gt', value: 5 })).toEqual([1, 5]);
    expect(one({ field: 'duration', op: 'gt', value: 5 })).toEqual([4, 6]); // minutes
    expect(one({ field: 'duration', op: 'between', value: 3, value2: 4 })).toEqual([1, 2, 3]);
    expect(one({ field: 'sampleRate', op: 'is', value: 44.1 })).toEqual([2, 3, 4, 5]); // kHz
    expect(one({ field: 'sampleRate', op: 'gt', value: 88 })).toEqual([1, 6]);
    expect(one({ field: 'bitDepth', op: 'gt', value: 16 })).toEqual([1]);
    expect(one({ field: 'bitDepth', op: 'lt', value: 24 })).toEqual([2, 3, 5, 6]); // lossy MP3 has no bit depth
  });

  it('ages: in last N days / not in last N days (never = not)', () => {
    expect(one({ field: 'lastPlayed', op: 'inLast', value: 30 })).toEqual([1, 5]);
    expect(one({ field: 'lastPlayed', op: 'inLast', value: 365 })).toEqual([1, 3, 5]);
    expect(one({ field: 'lastPlayed', op: 'notInLast', value: 90 })).toEqual([2, 3, 4, 6]);
    expect(one({ field: 'added', op: 'inLast', value: 7 })).toEqual([5]);
    expect(one({ field: 'added', op: 'notInLast', value: 7 })).toEqual([1, 2, 3, 4, 6]);
  });

  it('flags', () => {
    expect(one({ field: 'loved', op: 'true' })).toEqual([1, 4]);
    expect(one({ field: 'loved', op: 'false' })).toEqual([2, 3, 5, 6]);
    expect(one({ field: 'lossless', op: 'false' })).toEqual([4]);
    expect(one({ field: 'hires', op: 'true' })).toEqual([1, 6]); // 24/96 and DSD
  });

  it('ALL vs ANY', () => {
    const conditions: SmartCondition[] = [{ field: 'year', op: 'is', value: 1997 }, { field: 'loved', op: 'true' }];
    expect(run({ match: 'all', conditions })).toEqual([4]);
    expect(run({ match: 'any', conditions })).toEqual([1, 3, 4]);
  });

  it('incomplete conditions are ignored instead of emptying the list', () => {
    expect(conditionReady({ field: 'artist', op: 'contains', value: '  ' })).toBe(false);
    expect(conditionReady({ field: 'year', op: 'gt' })).toBe(false);
    expect(conditionReady({ field: 'year', op: 'between', value: 1990 })).toBe(false);
    expect(conditionReady({ field: 'loved', op: 'true' })).toBe(true);
    expect(run({ conditions: [{ field: 'artist', op: 'contains', value: '' }, { field: 'year', op: 'gt' }] })).toEqual(IDS);
    expect(run({ conditions: [{ field: 'artist', op: 'contains', value: '' }, { field: 'loved', op: 'true' }] })).toEqual([1, 4]);
    expect(run({ match: 'any', conditions: [{ field: 'year', op: 'between', value: 1990 }, { field: 'loved', op: 'true' }] })).toEqual([1, 4]);
  });

  it('unknown ids are skipped', () => {
    expect(evaluateSmart(emptyRule(), [1, 99, 2], get, NOW)).toEqual([1, 2]);
  });
});

describe('evaluateSmart — sort and limit', () => {
  it('sorts by a field, ties keep library order', () => {
    expect(run({ sort: { by: 'playCount', dir: 'desc' } })).toEqual([1, 5, 3, 4, 2, 6]);
    expect(run({ sort: { by: 'year', dir: 'asc' } })).toEqual([5, 3, 4, 1, 2, 6]); // no year first
    // same collator as the library ('ru': Cyrillic before Latin)
    expect(run({ sort: { by: 'title', dir: 'asc' } }).map((id) => byId.get(id)!.title)).toEqual(['Группа крови', 'Block Rockin’ Beats', 'Crawling', 'DSD Thing', 'My Own Summer', 'Papercut']);
    expect(run({ sort: { by: 'artist', dir: 'asc' } })[0]).toBe(5);
    expect(run({ sort: { by: 'artist', dir: 'desc' } })[0]).toBe(4);
    expect(run({ sort: { by: 'lastPlayed', dir: 'desc' } }).slice(0, 4)).toEqual([1, 5, 3, 4]);
    expect(run({ sort: { by: 'added', dir: 'desc' } })[0]).toBe(5);
    expect(run({ sort: { by: 'duration', dir: 'desc' } }).slice(0, 2)).toEqual([6, 4]);
  });

  it('random is a seeded, stable shuffle', () => {
    const a = run({ sort: { by: 'random', dir: 'asc' }, seed: 1 });
    expect(a).toEqual(run({ sort: { by: 'random', dir: 'desc' }, seed: 1 })); // direction is irrelevant, order is stable
    expect([...a].sort((x, y) => x - y)).toEqual(IDS);
    const orders = new Set([1, 2, 3, 4, 5, 6, 7, 8].map((seed) => run({ sort: { by: 'random', dir: 'asc' }, seed }).join()));
    expect(orders.size).toBeGreaterThan(3);
  });

  it('limits by tracks or by minutes', () => {
    expect(run({ sort: { by: 'playCount', dir: 'desc' }, limit: { n: 2, unit: 'tracks' } })).toEqual([1, 5]);
    expect(run({ limit: { n: 100, unit: 'tracks' } })).toEqual(IDS);
    // 200 + 209 = 409 s fit into 7 min (420 s); the third (200 s) does not
    expect(run({ limit: { n: 7, unit: 'minutes' } })).toEqual([1, 2]);
    expect(run({ limit: { n: 1, unit: 'minutes' } })).toEqual([]);
  });
});

describe('rule storage', () => {
  it('round-trips through the `smart:` string', () => {
    const rule: SmartRule = { v: 1, match: 'any', conditions: [{ field: 'artist', op: 'contains', value: 'кино' }, { field: 'year', op: 'between', value: 1990, value2: 2000 }, { field: 'hires', op: 'true' }], sort: { by: 'random', dir: 'asc' }, limit: { n: 50, unit: 'minutes' }, seed: 42 };
    const s = serializeSmartRule(rule);
    expect(isSmartRule(s)).toBe(true);
    expect(parseSmartRule(s)).toEqual(rule);
    expect(parseSmartRule(s)).toBe(parseSmartRule(s)); // memoized
  });

  it('is tolerant to junk', () => {
    expect(parseSmartRule('all')).toBeNull();
    expect(parseSmartRule(undefined)).toBeNull();
    expect(parseSmartRule('smart:{broken')).toBeNull();
    expect(sanitizeRule(null)).toEqual(emptyRule());
    const r = sanitizeRule({ match: 'weird', conditions: [{ field: 'nope', op: 'is', value: 1 }, { field: 'year', op: 'contains', value: 'x' }, { field: 'year', op: 'gt', value: '1999' }, { field: 'title', op: 'is', value: 5 }, 7], sort: { by: 'rating' }, limit: { n: -3 }, seed: 'x' });
    expect(r).toEqual({ v: 1, match: 'all', conditions: [{ field: 'year', op: 'gt', value: 1999 }, { field: 'title', op: 'is', value: '5' }] });
    expect(sanitizeRule({ limit: { n: '25', unit: 'whatever' } }).limit).toEqual({ n: 25, unit: 'tracks' });
  });

  it('knows which rules depend on play stats and on the clock', () => {
    expect(smartUsesStats(emptyRule())).toBe(false);
    expect(smartUsesStats({ ...emptyRule(), conditions: [{ field: 'playCount', op: 'is', value: 0 }] })).toBe(true);
    expect(smartUsesStats({ ...emptyRule(), sort: { by: 'lastPlayed', dir: 'desc' } })).toBe(true);
    expect(smartUsesStats({ ...emptyRule(), conditions: [{ field: 'added', op: 'inLast', value: 3 }] })).toBe(false);
    expect(smartUsesClock({ ...emptyRule(), conditions: [{ field: 'added', op: 'inLast', value: 3 }] })).toBe(true);
    expect(smartClockStamp(emptyRule(), NOW)).toBe('');
    const clock = { ...emptyRule(), conditions: [{ field: 'lastPlayed', op: 'inLast', value: 3 } as SmartCondition] };
    expect(smartClockStamp(clock, NOW)).not.toBe(smartClockStamp(clock, NOW + DAY));
  });
});

describe('builder helpers', () => {
  it('templates are valid rules', () => {
    expect(TEMPLATES).toHaveLength(5);
    for (const t of TEMPLATES) {
      expect(sanitizeRule(t.rule)).toEqual(t.rule);
      expect(t.rule.conditions.every(conditionReady)).toBe(true);
    }
    expect(run(TEMPLATES[0].rule)).toEqual([2, 6]); // 0 plays
    expect(run(TEMPLATES[1].rule)).toEqual([3]); // forgotten: >=2 plays, not in last 180d
    expect(run(TEMPLATES[2].rule)).toEqual([1, 6]); // hi-res
    expect(run(TEMPLATES[3].rule)).toEqual([1]); // loved + played within a year
    expect(run(TEMPLATES[4].rule)).toEqual([1, 5]); // recently played: last 30 days, newest play first
  });

  it('supports isEmpty, isNotEmpty, gte, lte, bitrate, neverPlayed and inPlaylist', () => {
    expect(one({ field: 'year', op: 'isEmpty' })).toEqual([5]);
    expect(one({ field: 'year', op: 'isNotEmpty' })).toEqual([1, 2, 3, 4, 6]);
    expect(one({ field: 'playCount', op: 'gte', value: 7 })).toEqual([1, 5]);
    expect(one({ field: 'playCount', op: 'lte', value: 1 })).toEqual([2, 4, 6]);
    expect(one({ field: 'bitrate', op: 'lte', value: 320 })).toEqual([4]);
    expect(one({ field: 'neverPlayed', op: 'true' })).toEqual([2, 6]);
    expect(evaluateSmart({ ...emptyRule(), conditions: [{ field: 'inPlaylist', op: 'true' }] }, IDS, get, NOW, new Set([1, 3]))).toEqual([1, 3]);
    expect(evaluateSmart({ ...emptyRule(), conditions: [{ field: 'inPlaylist', op: 'false' }] }, IDS, get, NOW, new Set([1, 3]))).toEqual([2, 4, 5, 6]);
  });

  it('switching the field keeps a compatible value', () => {
    expect(conditionFor('artist')).toEqual({ field: 'artist', op: 'contains', value: '' });
    expect(conditionFor('album', { field: 'artist', op: 'startsWith', value: 'lin' })).toEqual({ field: 'album', op: 'startsWith', value: 'lin' });
    expect(conditionFor('year', { field: 'artist', op: 'contains', value: 'lin' })).toEqual({ field: 'year', op: 'is' });
    expect(conditionFor('duration', { field: 'year', op: 'between', value: 3, value2: 5 })).toEqual({ field: 'duration', op: 'between', value: 3, value2: 5 });
    expect(conditionFor('loved', { field: 'year', op: 'gt', value: 3 })).toEqual({ field: 'loved', op: 'true' });
    expect(conditionFor('lastPlayed')).toEqual({ field: 'lastPlayed', op: 'inLast', value: 30 });
  });
});
