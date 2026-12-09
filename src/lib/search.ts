/**
 * Filtering + sorting for track lists (playlist table, album pages). The palette's fuzzy ranking
 * lives in `searchIndex.ts`; both share one `normalize()` so a query means the same thing everywhere.
 *
 * Lists are represented as `base: TrackId[]` (the playlist contents, duplicates allowed) plus an
 * `order: number[]` of indices into `base` — the visible (filtered + sorted) rows. Working with
 * indices instead of ids keeps duplicates distinct for selection/removal/reorder.
 *
 * Normalized strings are cached per Track object (the library store keeps Track objects stable
 * while unchanged), so filtering 10k tracks is a few `includes()` calls per row.
 */
import type { Track, TrackId } from '@/api/types';
import { normalize, swapLayout } from './searchIndex';

export { normalize };

/** Split a user query into normalized tokens (all must match). */
export function queryTokens(q: string): string[] {
  const n = normalize(q);
  return n ? n.split(' ') : [];
}

const hayCache = new WeakMap<Track, string>();
const SEP = String.fromCharCode(1);
/** Normalized haystack over artist / title / album / year / genre (fields separated by U+0001; new fields go last). */
export function trackHay(t: Track): string {
  let h = hayCache.get(t);
  if (h === undefined) {
    h = [normalize(t.artist), normalize(t.title), normalize(t.album), t.year ?? '', normalize(t.genre)].join(SEP);
    hayCache.set(t, h);
  }
  return h;
}

export function matchesTokens(hay: string, tokens: string[]): boolean {
  for (const tok of tokens) if (!hay.includes(tok)) return false;
  return true;
}

export type SortKey = 'pos' | 'artist' | 'title' | 'album' | 'year' | 'dur' | 'loved' | 'format' | 'plays' | 'added';
export interface SortTerm { key: SortKey; dir: 1 | -1 }
export interface SortState { key: SortKey | null; dir: 1 | -1; then?: SortTerm }
export const NO_SORT: SortState = { key: null, dir: 1 };

/**
 * Header click cycle: off → asc → desc → off (clicking another column starts at asc).
 * With `shift = true` while a primary sort is active on another column: adds / cycles / clears a secondary sort (`then`).
 */
export function nextSort(cur: SortState, key: SortKey, shift = false): SortState {
  if (shift && cur.key && cur.key !== key) {
    if (!cur.then || cur.then.key !== key) return { key: cur.key, dir: cur.dir, then: { key, dir: 1 } };
    if (cur.then.dir === 1) return { key: cur.key, dir: cur.dir, then: { key, dir: -1 } };
    return { key: cur.key, dir: cur.dir };
  }
  if (cur.key !== key) return { key, dir: 1 };
  if (cur.dir === 1) return { key, dir: -1 };
  return NO_SORT;
}

interface SortKeys { artist: string; title: string; album: string; codec: string }
const keyCache = new WeakMap<Track, SortKeys>();
function sortKeys(t: Track): SortKeys {
  let k = keyCache.get(t);
  if (!k) { k = { artist: normalize(t.artist), title: normalize(t.title), album: normalize(t.album), codec: normalize(t.codec) }; keyCache.set(t, k); }
  return k;
}
/** Sorts after every normalized string (tracks missing from the library go last). */
const LAST = String.fromCharCode(0xffff);
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const cmpNum = (a: number, b: number) => a - b;

type TrackPred = (t: Track) => boolean;

/** Extract structured prefixes (`is:loved`, `is:hires`, `is:lossless`, `is:lossy`, `codec:<c>`, `year:<YYYY[-YYYY]>`) + free text. */
function parseFilter(query: string): { preds: TrackPred[]; text: string } {
  const preds: TrackPred[] = [];
  const rest: string[] = [];
  for (const raw of query.trim().split(/\s+/)) {
    if (!raw) continue;
    const low = raw.toLowerCase();
    if (low === 'is:loved') { preds.push((t) => t.loved); continue; }
    if (low === 'is:hires') { preds.push((t) => t.lossless && ((t.bitDepth ?? 0) >= 24 || t.sampleRate >= 88200)); continue; }
    if (low === 'is:lossless') { preds.push((t) => t.lossless); continue; }
    if (low === 'is:lossy') { preds.push((t) => !t.lossless); continue; }
    if (low.startsWith('codec:') && low.length > 6) {
      const val = normalize(low.slice(6));
      if (val) { preds.push((t) => sortKeys(t).codec.includes(val)); continue; }
    }
    if (low.startsWith('year:') && low.length > 5) {
      const val = low.slice(5);
      const range = /^(\d{4})-(\d{4})$/.exec(val);
      if (range) {
        const a = Math.min(Number(range[1]), Number(range[2])), b = Math.max(Number(range[1]), Number(range[2]));
        preds.push((t) => t.year != null && t.year >= a && t.year <= b);
        continue;
      }
      if (/^\d{4}$/.test(val)) {
        const y = Number(val);
        preds.push((t) => t.year === y);
        continue;
      }
    }
    rest.push(raw);
  }
  return { preds, text: rest.join(' ') };
}

function scan(base: TrackId[], tokens: string[], preds: TrackPred[], getTrack: (id: TrackId) => Track | undefined): number[] {
  const out: number[] = [];
  for (let i = 0; i < base.length; i++) {
    const t = getTrack(base[i]);
    if (!t) continue;
    let ok = true;
    for (const p of preds) if (!p(t)) { ok = false; break; }
    if (ok && (!tokens.length || matchesTokens(trackHay(t), tokens))) out.push(i);
  }
  return out;
}

/**
 * Indices into `base` that pass the filter, in base order. Supports structured prefixes (`is:loved`, `is:hires`,
 * `is:lossless`, `is:lossy`, `codec:flac`, `year:2000`, `year:1990-1999`) alongside free text. When free text
 * matches nothing, it is retried in the other keyboard layout («дштлшт» → "linkin", "rbyj" → «кино»).
 */
export function filterOrder(base: TrackId[], query: string, getTrack: (id: TrackId) => Track | undefined): number[] {
  const { preds, text } = parseFilter(query);
  const tokens = queryTokens(text);
  if (!preds.length && !tokens.length) {
    const out = new Array<number>(base.length);
    for (let i = 0; i < base.length; i++) out[i] = i;
    return out;
  }
  const hits = scan(base, tokens, preds, getTrack);
  if (hits.length || !tokens.length) return hits;
  const alt = queryTokens(swapLayout(text));
  return alt.length && alt.join(' ') !== tokens.join(' ') ? scan(base, alt, preds, getTrack) : hits;
}

function buildKeyCmp(order: number[], base: TrackId[], key: SortKey, dir: 1 | -1, getTrack: (id: TrackId) => Track | undefined, includeTie: boolean): (a: number, b: number) => number {
  if (key === 'pos') return (a, b) => (a - b) * dir;
  const n = base.length;
  const miss = new Uint8Array(n);
  const s1: string[] = new Array(n), s2: string[] = new Array(n);
  const n1 = new Float64Array(n), n2 = new Float64Array(n), n3 = new Float64Array(n);
  for (const i of order) {
    const t = getTrack(base[i]); s1[i] = s2[i] = '';
    if (!t) { miss[i] = 1; continue; }
    const k = sortKeys(t);
    switch (key) {
      case 'artist':
        if (!k.artist) miss[i] = 1;
        s1[i] = k.artist || LAST; n1[i] = t.year ?? 0; s2[i] = k.album; n2[i] = t.discNo ?? 0; n3[i] = t.trackNo ?? 0; break;
      case 'title':
        if (!k.title) miss[i] = 1;
        s1[i] = k.title || LAST; break;
      case 'album':
        if (!k.album) miss[i] = 1;
        s1[i] = k.album || LAST; n1[i] = t.discNo ?? 0; n2[i] = t.trackNo ?? 0; break;
      case 'year':
        if (t.year == null) miss[i] = 1;
        n1[i] = t.year ?? Infinity; break;
      case 'dur':
        n1[i] = t.duration; break;
      case 'loved':
        n1[i] = t.loved ? 1 : 0; break;
      case 'format':
        s1[i] = k.codec || LAST; n1[i] = t.bitDepth ?? 0; n2[i] = t.sampleRate; break;
      case 'plays':
        n1[i] = t.playCount; break;
      case 'added':
        n1[i] = t.addedAt; break;
    }
  }
  const numeric = key === 'year' || key === 'dur' || key === 'loved' || key === 'plays' || key === 'added';
  const primary = key === 'format'
    ? (a: number, b: number) => (cmpStr(s1[a], s1[b]) || cmpNum(n1[a], n1[b]) || cmpNum(n2[a], n2[b])) * dir
    : numeric
      ? (a: number, b: number) => cmpNum(n1[a], n1[b]) * dir
      : (a: number, b: number) => cmpStr(s1[a], s1[b]) * dir;
  const tie = !includeTie ? () => 0
    : key === 'artist'
      ? (a: number, b: number) => cmpNum(n1[a], n1[b]) || cmpStr(s2[a], s2[b]) || cmpNum(n2[a], n2[b]) || cmpNum(n3[a], n3[b])
      : key === 'album'
        ? (a: number, b: number) => cmpNum(n1[a], n1[b]) || cmpNum(n2[a], n2[b])
        : () => 0;
  return (a, b) => (miss[a] - miss[b]) || primary(a, b) || tie(a, b);
}

/**
 * Sort `order` (indices into base) into a new array. Stable: ties keep playlist position.
 * Keys are extracted once per row into flat arrays (normalized strings are cached per Track), so the
 * comparator does no Map / WeakMap lookups (≈2–5 ms for 8k rows).
 */
export function sortOrder(order: number[], base: TrackId[], sort: SortState, getTrack: (id: TrackId) => Track | undefined): number[] {
  if (!sort.key) return order;
  if (sort.key === 'pos' && !sort.then) return sort.dir === 1 ? order : [...order].reverse();
  const hasThen = !!sort.then && sort.then.key !== sort.key;
  const c1 = buildKeyCmp(order, base, sort.key, sort.dir, getTrack, !hasThen);
  const c2 = hasThen ? buildKeyCmp(order, base, sort.then!.key, sort.then!.dir, getTrack, true) : null;
  return [...order].sort((a, b) => c1(a, b) || (c2 ? c2(a, b) : 0) || a - b);
}

/** Visible rows for a list: filter then sort. */
export function computeOrder(base: TrackId[], query: string, sort: SortState, getTrack: (id: TrackId) => Track | undefined): number[] {
  return sortOrder(filterOrder(base, query, getTrack), base, sort, getTrack);
}
