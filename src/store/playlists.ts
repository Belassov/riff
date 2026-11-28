/**
 * Playlists store + undo/redo. Every mutation of a normal playlist goes through `edit()`,
 * which records the previous trackIds so Ctrl+Z / Ctrl+Y work for add/remove/reorder.
 */
import { create } from 'zustand';
import { api } from '@/api';
import type { Playlist, PlaylistId, TrackId } from '@/api/types';
import { useLibrary } from './library';
import { isHiRes } from '@/lib/format';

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

export async function undoPlaylistEdit(): Promise<string | null> {
  const s = usePlaylists.getState(); const e = s.undo[s.undo.length - 1]; if (!e) return null;
  usePlaylists.setState({ undo: s.undo.slice(0, -1), redo: [...s.redo, e], list: s.list.map((x) => (x.id === e.id ? { ...x, trackIds: e.before } : x)) });
  await api.setPlaylistTracks(e.id, e.before); return e.label;
}
export async function redoPlaylistEdit(): Promise<string | null> {
  const s = usePlaylists.getState(); const e = s.redo[s.redo.length - 1]; if (!e) return null;
  usePlaylists.setState({ redo: s.redo.slice(0, -1), undo: [...s.undo, e], list: s.list.map((x) => (x.id === e.id ? { ...x, trackIds: e.after } : x)) });
  await api.setPlaylistTracks(e.id, e.after); return e.label;
}

const DAY = 86400_000;
/** Resolve the track ids of any playlist (auto playlists are computed from the library). */
export function resolvePlaylistIds(p: Playlist): TrackId[] {
  if (p.kind === 'normal') return p.trackIds;
  const { allIds, tracks } = useLibrary.getState();
  const T = (id: TrackId) => tracks.get(id)!;
  switch (p.rule) {
    case 'all': return allIds;
    case 'hires': return allIds.filter((id) => isHiRes(T(id)));
    // Newest 300 by file creation time (a 30-day window is empty for a mature library).
    case 'recent': return [...allIds].sort((a, b) => T(b).addedAt - T(a).addedAt).slice(0, 300);
    case 'most-played': return allIds.filter((id) => T(id).playCount > 0).sort((a, b) => T(b).playCount - T(a).playCount).slice(0, 200);
    case 'loved': return allIds.filter((id) => T(id).loved);
    case 'forgotten': return allIds.filter((id) => T(id).playCount > 2 && (T(id).lastPlayed ?? 0) < Date.now() - 90 * DAY);
    default: return [];
  }
}

export const AUTO_KIND_LABEL: Record<string, string> = {
  all: 'Вся библиотека', hires: 'Умный плейлист · Hi-Res', recent: 'Умный плейлист · 300 новых',
  'most-played': 'Умный плейлист · статистика', loved: 'Умный плейлист · ♥', forgotten: 'Умный плейлист · давно не играл',
};
