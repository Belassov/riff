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

export type SortKey = 'pos' | 'artist' | 'title' | 'album' | 'year' | 'dur';
export interface SortState { key: SortKey | null; dir: 1 | -1 }
export const NO_SORT: SortState = { key: null, dir: 1 };

/** Header click cycle: off → asc → desc → off (clicking another column starts at asc). */
export function nextSort(cur: SortState, key: SortKey): SortState {
  if (cur.key !== key) return { key, dir: 1 };
  if (cur.dir === 1) return { key, dir: -1 };
  return NO_SORT;
}

interface SortKeys { artist: string; title: string; album: string }
const keyCache = new WeakMap<Track, SortKeys>();
function sortKeys(t: Track): SortKeys {
  let k = keyCache.get(t);
  if (!k) { k = { artist: normalize(t.artist), title: normalize(t.title), album: normalize(t.album) }; keyCache.set(t, k); }
  return k;
}
/** Sorts after every normalized string (tracks missing from the library go last). */
const LAST = String.fromCharCode(0xffff);
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const cmpNum = (a: number, b: number) => a - b;

function scan(base: TrackId[], tokens: string[], getTrack: (id: TrackId) => Track | undefined): number[] {
  const out: number[] = [];
  for (let i = 0; i < base.length; i++) {
    const t = getTrack(base[i]);
    if (t && matchesTokens(trackHay(t), tokens)) out.push(i);
  }
  return out;
}

/**
 * Indices into `base` that pass the filter, in base order. When nothing matches, the query is
 * retried as if typed in the other keyboard layout («дштлшт» → "linkin", "rbyj" → «кино»).
 */
export function filterOrder(base: TrackId[], query: string, getTrack: (id: TrackId) => Track | undefined): number[] {
  const tokens = queryTokens(query);
  if (!tokens.length) { const out = new Array<number>(base.length); for (let i = 0; i < base.length; i++) out[i] = i; return out; }
  const hits = scan(base, tokens, getTrack);
  if (hits.length) return hits;
  const alt = queryTokens(swapLayout(query));
  return alt.length && alt.join(' ') !== tokens.join(' ') ? scan(base, alt, getTrack) : hits;
}

/**
 * Sort `order` (indices into base) into a new array. Stable: ties keep playlist position.
 * Keys are extracted once per row into flat arrays (normalized strings are cached per Track), so the
 * comparator does no Map / WeakMap lookups (≈2–5 ms for 8k rows).
 */
export function sortOrder(order: number[], base: TrackId[], sort: SortState, getTrack: (id: TrackId) => Track | undefined): number[] {
  if (!sort.key) return order;
  const dir = sort.dir;
  if (sort.key === 'pos') return dir === 1 ? order : [...order].reverse();
  const key = sort.key, n = base.length;
  // Compare chain: missing rows always stay last regardless of `dir`; primary key flips with `dir`;
  // intra-album secondary keys (year/album/disc/track) stay ascending so albums don't play backwards on Z→A.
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
    }
  }
  const primary = key === 'year' || key === 'dur'
    ? (a: number, b: number) => cmpNum(n1[a], n1[b]) * dir
    : (a: number, b: number) => cmpStr(s1[a], s1[b]) * dir;
  const tie = key === 'artist'
    ? (a: number, b: number) => cmpNum(n1[a], n1[b]) || cmpStr(s2[a], s2[b]) || cmpNum(n2[a], n2[b]) || cmpNum(n3[a], n3[b])
    : key === 'album'
      ? (a: number, b: number) => cmpNum(n1[a], n1[b]) || cmpNum(n2[a], n2[b])
      : () => 0;
  return [...order].sort((a, b) => (miss[a] - miss[b]) || primary(a, b) || tie(a, b) || a - b);
}

/** Visible rows for a list: filter then sort. */
export function computeOrder(base: TrackId[], query: string, sort: SortState, getTrack: (id: TrackId) => Track | undefined): number[] {
  return sortOrder(filterOrder(base, query, getTrack), base, sort, getTrack);
}
