/**
 * Smart playlists: rule model + evaluator (pure, no store imports — unit-tested in evaluate.test.ts).
 *
 * A smart playlist is a `Playlist` of kind 'auto' whose `rule` is `smart:<json of SmartRule>`.
 * The rule is evaluated ONLY here (the backend just stores the string; for .m3u8 export the UI
 * passes the resolved ids), so there is exactly one implementation of the semantics:
 *   - conditions are combined with ALL / ANY; incomplete conditions (empty text, no number) are
 *     ignored, so a half-typed row never empties the list; no usable conditions = every track;
 *   - text operators are case-insensitive; numbers use the UI units (duration: minutes,
 *     sample rate: kHz); a missing value (no year, lossy bit depth) only matches «не равно»;
 *   - ages are whole days back from now: «за последние N дней» / «не за последние N дней»
 *     (never played counts as «не за последние»);
 *   - sort is stable (ties keep library order); 'random' is a shuffle seeded by `rule.seed`, so the
 *     order stays put until the user re-rolls it;
 *   - limit: first N tracks, or as many leading tracks as fit into N minutes.
 * `resolvePlaylistIds` (src/store/playlists.ts) calls `evaluateSmart`; the cache in
 * features/playlist/data.ts re-resolves on library `version` (+ `statsVersion` when
 * `smartUsesStats`, + the day number when `smartUsesClock`).
 */
import { intlLocale } from '@/i18n';
import type { Track, TrackId } from '@/api/types';

export const SMART_PREFIX = 'smart:';

export type SmartFieldType = 'text' | 'number' | 'age' | 'flag';

export const SMART_FIELDS = {
  title: 'text', artist: 'text', albumArtist: 'text', album: 'text', genre: 'text', codec: 'text', path: 'text',
  year: 'number', duration: 'number', playCount: 'number', bitDepth: 'number', sampleRate: 'number', bitrate: 'number',
  lastPlayed: 'age', added: 'age',
  loved: 'flag', lossless: 'flag', hires: 'flag', inPlaylist: 'flag', neverPlayed: 'flag',
} as const satisfies Record<string, SmartFieldType>;

export type SmartField = keyof typeof SMART_FIELDS;

export const SMART_OPS = {
  text: ['contains', 'notContains', 'is', 'isNot', 'startsWith', 'isEmpty', 'isNotEmpty'],
  number: ['is', 'isNot', 'gt', 'gte', 'lt', 'lte', 'between', 'isEmpty', 'isNotEmpty'],
  age: ['inLast', 'notInLast'],
  flag: ['true', 'false'],
} as const satisfies Record<SmartFieldType, readonly string[]>;

export type SmartOp = (typeof SMART_OPS)[SmartFieldType][number];

export interface SmartCondition {
  field: SmartField;
  op: SmartOp;
  /** Text to match, a number (UI units), or days for age fields. Unused for flags. */
  value?: string | number;
  /** Upper bound of 'between'. */
  value2?: number;
}

export const SMART_SORT_KEYS = ['artist', 'album', 'title', 'year', 'duration', 'playCount', 'lastPlayed', 'added', 'random'] as const;
export type SmartSortKey = (typeof SMART_SORT_KEYS)[number];

export interface SmartRule {
  v: 1;
  match: 'all' | 'any';
  conditions: SmartCondition[];
  /** Absent = library order (artist → year → album → track). */
  sort?: { by: SmartSortKey; dir: 'asc' | 'desc' };
  limit?: { n: number; unit: 'tracks' | 'minutes' };
  /** Seed of the 'random' sort. */
  seed?: number;
}

export const emptyRule = (): SmartRule => ({ v: 1, match: 'all', conditions: [] });

export const isSmartRule = (rule: string | null | undefined): rule is string => !!rule && rule.startsWith(SMART_PREFIX);

const isField = (f: unknown): f is SmartField => typeof f === 'string' && Object.hasOwn(SMART_FIELDS, f);
const fieldType = (f: SmartField): SmartFieldType => SMART_FIELDS[f];
const num = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const n = Number(v.trim().replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
};

/** Keep only what the model knows (old / hand-edited JSON never throws). */
export function sanitizeRule(raw: unknown): SmartRule {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rule: SmartRule = { v: 1, match: o.match === 'any' ? 'any' : 'all', conditions: [] };
  for (const c of Array.isArray(o.conditions) ? o.conditions : []) {
    if (!c || typeof c !== 'object') continue;
    const { field, op, value, value2 } = c as Record<string, unknown>;
    if (!isField(field)) continue;
    const type = fieldType(field);
    if (!(SMART_OPS[type] as readonly unknown[]).includes(op)) continue;
    const cond: SmartCondition = { field, op: op as SmartOp };
    if (op === 'isEmpty' || op === 'isNotEmpty') { /* no value needed */ }
    else if (type === 'text') cond.value = typeof value === 'string' ? value : value == null ? '' : String(value);
    else if (type !== 'flag') { const v = num(value); if (v !== undefined) cond.value = v; const v2 = num(value2); if (op === 'between' && v2 !== undefined) cond.value2 = v2; }
    rule.conditions.push(cond);
  }
  const s = o.sort as Record<string, unknown> | undefined;
  if (s && (SMART_SORT_KEYS as readonly unknown[]).includes(s.by)) rule.sort = { by: s.by as SmartSortKey, dir: s.dir === 'desc' ? 'desc' : 'asc' };
  const l = o.limit as Record<string, unknown> | undefined;
  const n = l ? num(l.n) : undefined;
  if (n !== undefined && n > 0) rule.limit = { n: Math.min(100_000, Math.round(n)), unit: l!.unit === 'minutes' ? 'minutes' : 'tracks' };
  const seed = num(o.seed);
  if (seed !== undefined) rule.seed = Math.floor(seed) >>> 0;
  return rule;
}

const parsed = new Map<string, SmartRule | null>();
/** `smart:<json>` → rule (memoized per string; null = not a smart rule / broken JSON). */
export function parseSmartRule(rule: string | null | undefined): SmartRule | null {
  if (!isSmartRule(rule)) return null;
  let r = parsed.get(rule);
  if (r === undefined) {
    try { r = sanitizeRule(JSON.parse(rule.slice(SMART_PREFIX.length))); } catch { r = null; }
    if (parsed.size > 200) parsed.clear();
    parsed.set(rule, r);
  }
  return r;
}

export const serializeSmartRule = (rule: SmartRule): string => SMART_PREFIX + JSON.stringify(sanitizeRule(rule));

/** A condition the evaluator can use (flags and empty checks always; text needs text; numbers need a number, 'between' two). */
export function conditionReady(c: SmartCondition): boolean {
  const type = fieldType(c.field);
  if (type === 'flag' || c.op === 'isEmpty' || c.op === 'isNotEmpty') return true;
  if (type === 'text') return typeof c.value === 'string' && c.value.trim() !== '';
  if (num(c.value) === undefined) return false;
  return c.op !== 'between' || num(c.value2) !== undefined;
}

const STATS_FIELDS: ReadonlySet<string> = new Set(['playCount', 'lastPlayed', 'neverPlayed']);
/** Contents depend on play statistics (re-resolve on `statsVersion`). */
export const smartUsesStats = (r: SmartRule): boolean => r.conditions.some((c) => STATS_FIELDS.has(c.field)) || (!!r.sort && STATS_FIELDS.has(r.sort.by));
/** Contents depend on normal playlist membership (`inPlaylist`). */
export const smartUsesPlaylists = (r: SmartRule): boolean => r.conditions.some((c) => c.field === 'inPlaylist');
/** Contents depend on today's date (age conditions). */
export const smartUsesClock = (r: SmartRule): boolean => r.conditions.some((c) => fieldType(c.field) === 'age');

const DAY = 86400_000;
const isHiRes = (t: Track) => t.codec.startsWith('DSD') || ((t.bitDepth ?? 0) > 16 && t.sampleRate > 88000);

function textOf(t: Track, f: SmartField): string {
  switch (f) {
    case 'title': return t.title;
    case 'artist': return t.artist;
    case 'albumArtist': return t.albumArtist;
    case 'album': return t.album;
    case 'genre': return t.genre;
    case 'codec': return t.codec;
    case 'path': return t.path;
    default: return '';
  }
}
/** Numeric value in UI units; null = the track has no such value. */
function numberOf(t: Track, f: SmartField): number | null {
  switch (f) {
    case 'year': return t.year;
    case 'duration': return t.duration / 60;
    case 'playCount': return t.playCount;
    case 'bitDepth': return t.bitDepth;
    case 'sampleRate': return t.sampleRate / 1000;
    case 'bitrate': return t.bitrate;
    default: return null;
  }
}

type Test = (t: Track) => boolean;

function compile(c: SmartCondition, now: number, inPlaylistIds?: ReadonlySet<TrackId>): Test {
  const type = fieldType(c.field);
  if (type === 'flag') {
    const want = c.op === 'true';
    if (c.field === 'loved') return (t) => t.loved === want;
    if (c.field === 'lossless') return (t) => t.lossless === want;
    if (c.field === 'inPlaylist') return (t) => (inPlaylistIds?.has(t.id) ?? false) === want;
    if (c.field === 'neverPlayed') return (t) => (t.playCount === 0 && t.lastPlayed == null) === want;
    return (t) => isHiRes(t) === want;
  }
  if (type === 'text') {
    const f = c.field;
    if (c.op === 'isEmpty') return (t) => textOf(t, f).trim() === '';
    if (c.op === 'isNotEmpty') return (t) => textOf(t, f).trim() !== '';
    const q = String(c.value).trim().toLowerCase();
    switch (c.op) {
      case 'contains': return (t) => textOf(t, f).toLowerCase().includes(q);
      case 'notContains': return (t) => !textOf(t, f).toLowerCase().includes(q);
      case 'is': return (t) => textOf(t, f).trim().toLowerCase() === q;
      case 'isNot': return (t) => textOf(t, f).trim().toLowerCase() !== q;
      default: return (t) => textOf(t, f).trim().toLowerCase().startsWith(q);
    }
  }
  const f = c.field;
  if (c.op === 'isEmpty') return (t) => numberOf(t, f) == null;
  if (c.op === 'isNotEmpty') return (t) => numberOf(t, f) != null;
  const a = num(c.value)!;
  if (type === 'age') {
    const since = now - a * DAY, last = c.field === 'lastPlayed';
    const at = (t: Track) => (last ? t.lastPlayed : t.addedAt);
    return c.op === 'inLast' ? (t) => { const v = at(t); return v != null && v >= since; } : (t) => { const v = at(t); return v == null || v < since; };
  }
  const EPS = 1e-9;
  switch (c.op) {
    case 'is': return (t) => { const v = numberOf(t, f); return v != null && Math.abs(v - a) < EPS; };
    case 'isNot': return (t) => { const v = numberOf(t, f); return v == null || Math.abs(v - a) >= EPS; };
    case 'gt': return (t) => { const v = numberOf(t, f); return v != null && v > a; };
    case 'gte': return (t) => { const v = numberOf(t, f); return v != null && v >= a - EPS; };
    case 'lt': return (t) => { const v = numberOf(t, f); return v != null && v < a; };
    case 'lte': return (t) => { const v = numberOf(t, f); return v != null && v <= a + EPS; };
    default: {
      const b = num(c.value2)!, lo = Math.min(a, b), hi = Math.max(a, b);
      return (t) => { const v = numberOf(t, f); return v != null && v >= lo && v <= hi; };
    }
  }
}

/** Deterministic 32-bit mix of a track id and the rule seed (shuffle order). */
function mix(id: number, seed: number): number {
  let h = (id ^ seed) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

let collatorLang = '';
let collatorInst: Intl.Collator | null = null;
function getCollator(): Intl.Collator {
  const l = intlLocale();
  if (!collatorInst || collatorLang !== l) { collatorLang = l; collatorInst = new Intl.Collator(l, { sensitivity: 'base', numeric: true }); }
  return collatorInst;
}

function sortTracks(list: Track[], sort: NonNullable<SmartRule['sort']>, seed: number): Track[] {
  const n = list.length, idx = Array.from({ length: n }, (_, i) => i);
  const dir = sort.dir === 'desc' ? -1 : 1;
  let cmp: (a: number, b: number) => number;
  if (sort.by === 'artist' || sort.by === 'album' || sort.by === 'title') {
    const key = sort.by, keys = list.map((t) => t[key]), c = getCollator();
    cmp = (a, b) => c.compare(keys[a], keys[b]) * dir;
  } else {
    const vals = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const t = list[i];
      vals[i] = sort.by === 'random' ? mix(t.id, seed) : sort.by === 'year' ? t.year ?? 0 : sort.by === 'duration' ? t.duration
        : sort.by === 'playCount' ? t.playCount : sort.by === 'lastPlayed' ? t.lastPlayed ?? 0 : t.addedAt;
    }
    cmp = sort.by === 'random' ? (a, b) => vals[a] - vals[b] : (a, b) => (vals[a] - vals[b]) * dir;
  }
  idx.sort((a, b) => cmp(a, b) || a - b); // ties keep library order
  return idx.map((i) => list[i]);
}

/**
 * Track ids matching `rule`, out of `ids` (library order), sorted and limited.
 * `get` = id → Track (unknown ids are skipped). `now` is injectable for tests.
 */
export function evaluateSmart(
  rule: SmartRule,
  ids: readonly TrackId[],
  get: (id: TrackId) => Track | undefined,
  now = Date.now(),
  inPlaylistIds?: ReadonlySet<TrackId>,
): TrackId[] {
  const tests = rule.conditions.filter(conditionReady).map((c) => compile(c, now, inPlaylistIds));
  const any = rule.match === 'any';
  let list: Track[] = [];
  for (const id of ids) {
    const t = get(id); if (!t) continue;
    let ok = true;
    if (tests.length) {
      ok = !any;
      for (const test of tests) { if (test(t) === any) { ok = any; break; } }
    }
    if (ok) list.push(t);
  }
  if (rule.sort) list = sortTracks(list, rule.sort, rule.seed ?? 0);
  if (rule.limit) {
    if (rule.limit.unit === 'tracks') list = list.slice(0, rule.limit.n);
    else {
      const max = rule.limit.n * 60; let total = 0, k = 0;
      while (k < list.length && total + list[k].duration <= max) total += list[k++].duration;
      list = list.slice(0, k);
    }
  }
  return list.map((t) => t.id);
}

/** Stamp part for caches: changes when a clock-dependent rule may give another result (once a day). */
export const smartClockStamp = (r: SmartRule, now = Date.now()): string => (smartUsesClock(r) ? `d${Math.floor(now / DAY)}` : '');
