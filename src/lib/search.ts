/**
 * Filtering + sorting helpers for track lists (playlist table, album pages).
 *
 * Lists are represented as `base: TrackId[]` (the playlist contents, duplicates allowed) plus an
 * `order: number[]` of indices into `base` — the visible (filtered + sorted) rows. Working with
 * indices instead of ids keeps duplicates distinct for selection/removal/reorder.
 *
 * Normalized strings are cached per Track object (tracks are immutable per library version),
 * so filtering 10k tracks is a few `includes()` calls per row.
 */
import type { Track, TrackId } from '@/api/types';

const MARKS = /[̀-ͯ]/g;

/** Case/diacritics-insensitive form: "Ёлка Café" → "елка cafe" (also folds й→и, which is fine for search). */
export function normalize(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(MARKS, '');
}

/** Split a user query into normalized tokens (all must match). */
export function queryTokens(q: string): string[] {
  const n = normalize(q.trim());
  return n ? n.split(/\s+/).filter(Boolean) : [];
}

const hayCache = new WeakMap<Track, string>();
/** Normalized haystack over artist / title / album / year. */
export function trackHay(t: Track): string {
  let h = hayCache.get(t);
  if (h === undefined) {
    h = normalize(`${t.artist}\u0001${t.title}\u0001${t.album}\u0001${t.year ?? ''}`);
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
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const cmpNum = (a: number, b: number) => a - b;

/** Indices into `base` that pass the filter, in base order. */
export function filterOrder(base: TrackId[], query: string, getTrack: (id: TrackId) => Track | undefined): number[] {
  const tokens = queryTokens(query);
  const out: number[] = [];
  if (!tokens.length) { for (let i = 0; i < base.length; i++) out.push(i); return out; }
  for (let i = 0; i < base.length; i++) {
    const t = getTrack(base[i]);
    if (t && matchesTokens(trackHay(t), tokens)) out.push(i);
  }
  return out;
}

/** Sort `order` (indices into base) in place-free manner. Stable: ties keep playlist position. */
export function sortOrder(order: number[], base: TrackId[], sort: SortState, getTrack: (id: TrackId) => Track | undefined): number[] {
  if (!sort.key) return order;
  const dir = sort.dir;
  if (sort.key === 'pos') return dir === 1 ? order : [...order].reverse();
  const key = sort.key;
  const T = (i: number) => getTrack(base[i]);
  let cmp: (a: number, b: number) => number;
  switch (key) {
    case 'artist': cmp = (a, b) => {
      const x = T(a), y = T(b); if (!x || !y) return (x ? 0 : 1) - (y ? 0 : 1);
      return cmpStr(sortKeys(x).artist, sortKeys(y).artist) || cmpNum(x.year ?? 0, y.year ?? 0) || cmpStr(sortKeys(x).album, sortKeys(y).album)
        || cmpNum(x.discNo ?? 0, y.discNo ?? 0) || cmpNum(x.trackNo ?? 0, y.trackNo ?? 0);
    }; break;
    case 'title': cmp = (a, b) => cmpStr(T(a) ? sortKeys(T(a)!).title : '', T(b) ? sortKeys(T(b)!).title : ''); break;
    case 'album': cmp = (a, b) => {
      const x = T(a), y = T(b);
      return cmpStr(x ? sortKeys(x).album : '', y ? sortKeys(y).album : '') || cmpNum(x?.discNo ?? 0, y?.discNo ?? 0) || cmpNum(x?.trackNo ?? 0, y?.trackNo ?? 0);
    }; break;
    case 'year': cmp = (a, b) => cmpNum(T(a)?.year ?? Infinity, T(b)?.year ?? Infinity); break;
    case 'dur': cmp = (a, b) => cmpNum(T(a)?.duration ?? 0, T(b)?.duration ?? 0); break;
  }
  return [...order].sort((a, b) => cmp(a, b) * dir || a - b);
}

/** Visible rows for a list: filter then sort. */
export function computeOrder(base: TrackId[], query: string, sort: SortState, getTrack: (id: TrackId) => Track | undefined): number[] {
  return sortOrder(filterOrder(base, query, getTrack), base, sort, getTrack);
}
