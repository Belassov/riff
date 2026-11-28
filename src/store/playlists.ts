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
import { evaluateSmart, parseSmartRule } from '@/features/smart/evaluate';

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
  async load() { set({ list: await api.getPlaylists() }); },
  byId: (id) => get().list.find((p) => p.id === id),
  async edit(id, after, label) {
    const p = get().byId(id); if (!p || p.kind !== 'normal') return;
    const e: Edit = { id, before: p.trackIds, after, label };
    set((s) => ({ list: s.list.map((x) => (x.id === id ? { ...x, trackIds: after } : x)), undo: [...s.undo.slice(-99), e], redo: [] }));
    await api.setPlaylistTracks(id, after);
  },
}));

api.on('playlists:changed', (list) => usePlaylists.setState({ list }));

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

const DAY = 86400_000;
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
    case 'forgotten': { const old = Date.now() - 90 * DAY; return allIds.filter((id) => { const t = T(id); return t.playCount > 2 && (t.lastPlayed ?? 0) < old; }); }
    default: {
      // user-defined smart playlist: `smart:<json>` (rule builder, src/features/smart)
      const rule = parseSmartRule(p.rule);
      return rule ? evaluateSmart(rule, allIds, (id) => tracks.get(id)) : [];
    }
  }
}

export const AUTO_KIND_LABEL: Record<string, string> = {
  all: 'Вся библиотека', hires: 'Умный плейлист · Hi-Res', recent: 'Умный плейлист · 300 новых',
  'most-played': 'Умный плейлист · статистика', loved: 'Умный плейлист · ♥', forgotten: 'Умный плейлист · давно не играл',
};
