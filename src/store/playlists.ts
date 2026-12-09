/**
 * Playlists store + undo/redo. Every mutation of a normal playlist goes through `edit()`,
 * which records the previous trackIds so Ctrl+Z / Ctrl+Y work for add/remove/reorder.
 * Auto playlists (kind 'auto') have no stored contents: `resolvePlaylistIds()` computes them
 * from the library (cached per library version in features/playlist/data.ts).
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { Playlist, PlaylistId, Track, TrackId } from '@/api/types';
import { useLibrary } from './library';
import { isHiRes } from '@/lib/format';
import { evaluateSmart, parseSmartRule, smartUsesPlaylists } from '@/features/smart/evaluate';
import { t, type Key } from '@/i18n';

interface Edit { id: PlaylistId; before: TrackId[]; after: TrackId[]; label: string }

interface PlaylistsStore {
  list: Playlist[];
  undo: Edit[];
  redo: Edit[];
  load(): Promise<void>;
  byId(id: PlaylistId): Playlist | undefined;
  /** Replace contents of a normal playlist with undo record. */
  edit(id: PlaylistId, after: TrackId[], label: string): Promise<void>;
}

export const usePlaylists = create<PlaylistsStore>((set, get) => ({
  list: [], undo: [], redo: [],
  async load() {
    const version = orderVersion;
    let list = await api.getPlaylists();
    // A snapshot taken before a local reorder (or while one is still being saved) carries an older order: keep its
    // content, take the order from the screen. `createPlaylist` reloads after the «create» echo has already shown the
    // new playlist, so Alt+↑ pressed in between used to be undone when this snapshot landed (and Alt+↓ then found the
    // playlist last and did nothing).
    if (version !== orderVersion || pendingOrders.length) list = withOrder(list, get().list.map((p) => String(p.id)));
    set({ list: localizePlaylists(list) });
  },
  byId: (id) => get().list.find((p) => p.id === id),
  async edit(id, after, label) {
    const p = get().byId(id); if (!p || p.kind !== 'normal') return;
    const e: Edit = { id, before: p.trackIds, after, label };
    set((s) => ({ list: s.list.map((x) => (x.id === id ? { ...x, trackIds: after } : x)), undo: [...s.undo.slice(-99), e], redo: [] }));
    await api.setPlaylistTracks(id, after);
  },
}));

/**
 * Sidebar order saves still in flight (newest last), as id-order keys. The backend answers every save with a
 * `playlists:changed` echo; with two quick reorders (Alt+↑ ↑) the echo of the first used to land after the second
 * was applied locally and put the list back one step — so echoes of an older, superseded save are ignored.
 */
const pendingOrders: string[] = [];
const orderKey = (ids: PlaylistId[]) => ids.join('\n');
let orderChain: Promise<void> = Promise.resolve();
/** Bumped by every sidebar reorder, so `load()` can tell that its snapshot was requested before one. */
let orderVersion = 0;
/** `list` sorted by `order`; playlists missing from `order` (new ones) keep their place after the known ones. */
export function withOrder<T extends { id: PlaylistId }>(list: T[], order: string[]): T[] {
  const pos = new Map(order.map((id, i) => [id, i]));
  return list.map((p, i) => ({ p, k: pos.get(String(p.id)) ?? order.length + i })).sort((a, b) => a.k - b.k).map((x) => x.p);
}
/** Persist a new sidebar order (the store's `list` is already reordered by the caller). */
export function savePlaylistOrder(ids: PlaylistId[]): Promise<void> {
  const key = orderKey(ids); pendingOrders.push(key); orderVersion++;
  // One at a time: the backend runs commands on a thread pool, so two quick saves could land in the wrong order and
  // leave an older order on disk (Alt+↑ ↑ ↓ under load).
  const run = orderChain.then(() => api.setPlaylistOrder(ids));
  orderChain = run.catch(() => {});
  return run.catch((e) => { const i = pendingOrders.indexOf(key); if (i >= 0) pendingOrders.splice(i, 1); throw e; });
}

api.on('playlists:changed', (list) => {
  const i = pendingOrders.indexOf(orderKey(list.map((p) => p.id)));
  if (i >= 0) { // the echo of our own save: apply only when nothing newer is waiting
    const newest = i === pendingOrders.length - 1;
    pendingOrders.splice(0, i + 1);
    if (!newest) return;
  } else if (pendingOrders.length) {
    // Some other change (a new / renamed playlist…) sent before our newer order reached the backend: take its
    // content, keep our order — a late echo of «create» used to put a just-moved playlist back at the end.
    list = withOrder(list, pendingOrders[pendingOrders.length - 1].split('\n'));
  }
  usePlaylists.setState({ list: localizePlaylists(list) });
});

/** Edits of playlists that no longer exist (deleted since) are skipped, not replayed into the void. */
const alive = (e: Edit) => usePlaylists.getState().list.some((p) => p.id === e.id && p.kind === 'normal');

async function step(from: 'undo' | 'redo'): Promise<string | null> {
  const s = usePlaylists.getState();
  const stack = s[from].filter(alive);
  const e = stack[stack.length - 1];
  if (!e) { if (stack.length !== s[from].length) usePlaylists.setState({ [from]: stack }); return null; }
  const to = from === 'undo' ? 'redo' : 'undo';
  const ids = from === 'undo' ? e.before : e.after;
  usePlaylists.setState({ [from]: stack.slice(0, -1), [to]: [...s[to], e], list: s.list.map((x) => (x.id === e.id ? { ...x, trackIds: ids } : x)) });
  await api.setPlaylistTracks(e.id, ids);
  return e.label;
}
export const undoPlaylistEdit = () => step('undo');
export const redoPlaylistEdit = () => step('redo');

/**
 * The `k` ids with the largest `score` (> 0), best first; ties keep library order.
 * O(n log n) on a typed array instead of an object comparator sort over the whole library.
 */
export function topBy(ids: TrackId[], score: (id: TrackId) => number, k: number): TrackId[] {
  const n = ids.length; const vals = new Float64Array(n);
  for (let i = 0; i < n; i++) vals[i] = score(ids[i]);
  let min = 0;
  if (n > k) { const sorted = vals.slice().sort(); min = Math.max(min, sorted[n - k]); }
  const pick: number[] = [];
  for (let i = 0; i < n; i++) if (vals[i] > 0 && vals[i] >= min) pick.push(i);
  pick.sort((a, b) => vals[b] - vals[a] || a - b);
  return pick.slice(0, k).map((i) => ids[i]);
}

/** Set of all track ids present in any normal (user) playlist, for smart `inPlaylist` conditions. */
export function normalPlaylistTrackIds(list = usePlaylists.getState().list): Set<TrackId> {
  const out = new Set<TrackId>();
  for (const p of list) if (p.kind === 'normal') for (const id of p.trackIds) out.add(id);
  return out;
}

/** Resolve the track ids of any playlist (auto playlists are computed from the library). */
export function resolvePlaylistIds(p: Playlist): TrackId[] {
  if (p.kind === 'normal') return p.trackIds;
  const { allIds, tracks } = useLibrary.getState();
  const T = (id: TrackId) => tracks.get(id) as Track;
  switch (p.rule) {
    case 'all': return allIds;
    case 'hires': return allIds.filter((id) => isHiRes(T(id)));
    // Newest 300 by file creation time (a 30-day window is empty for a mature library).
    case 'recent': return topBy(allIds, (id) => T(id).addedAt, 300);
    case 'most-played': return topBy(allIds, (id) => T(id).playCount, 200);
    case 'loved': return allIds.filter((id) => T(id).loved);
    default: {
      // user-defined smart playlist: `smart:<json>` (rule builder, src/features/smart)
      const rule = parseSmartRule(p.rule);
      if (!rule) return [];
      return evaluateSmart(rule, allIds, (id) => tracks.get(id), Date.now(), smartUsesPlaylists(rule) ? normalPlaylistTrackIds() : undefined);
    }
  }
}

const AUTO_KIND: Record<string, Key> = {
  all: 'common.autoKind.all', hires: 'common.autoKind.hires', recent: 'common.autoKind.recent',
  'most-played': 'common.autoKind.mostPlayed', loved: 'common.autoKind.loved',
};
/** Header line of an auto playlist («Умный плейлист · ♥»); null for a rule without one (smart playlists). */
export const autoKindLabel = (rule: string | null | undefined): string | null => (rule && AUTO_KIND[rule] ? t(AUTO_KIND[rule]) : null);

/**
 * Built-in auto playlists show their name in the UI language. The backend stores the name it created them with
 * (Russian in libraries made before 0.3, English since); a name the user changed is kept as it is.
 */
const AUTO_NAME: Record<string, { key: Key; stored: string[] }> = {
  all: { key: 'common.autoName.all', stored: ['Все треки', 'All tracks'] }, // i18n-ok: names stored by older versions
  hires: { key: 'common.autoName.hires', stored: ['Hi-Res 24/96'] },
  recent: { key: 'common.autoName.recent', stored: ['Недавно добавленные', 'Recently added'] }, // i18n-ok: names stored by older versions
  most: { key: 'common.autoName.most', stored: ['Часто играю', 'Most played'] }, // i18n-ok: names stored by older versions
  loved: { key: 'common.autoName.loved', stored: ['Любимые', 'Loved'] }, // i18n-ok: names stored by older versions
};
export function localizePlaylists(list: Playlist[]): Playlist[] {
  return list.map((p) => {
    const a = p.kind === 'auto' ? AUTO_NAME[p.id] : undefined;
    return a && a.stored.includes(p.name) ? { ...p, name: t(a.key) } : p;
  });
}
/** Language switch (main.tsx): fresh names from the backend, localized again. */
export const relocalizePlaylists = () => usePlaylists.getState().load();
