/**
 * App-level operations shared by UI components and commands. Components call these instead of `api`
 * directly when the action has UX around it (toasts, undo, Auto-EQ, focus…).
 */
import { api } from '@/api';
import type { PlaylistId, TrackId } from '@/api/types';
import { getTrack, useLibrary } from '@/store/library';
import { getPosition, usePlayer } from '@/store/player';
import { resolvePlaylistIds, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useEq } from '@/store/eq';
import { askConfirm, askInput, toast, useUi } from '@/store/ui';
import { EQ_PRESETS } from '@/lib/eq';
import { tracksDone, tracksWord } from '@/lib/format';
import { computeOrder } from '@/lib/search';

/** Play `ids` starting at `index`; `sourceId` = playlist id / 'album:<id>' / 'search'. Applies Auto-EQ. */
export async function playTracks(ids: TrackId[], index: number, sourceId: string, sourceName: string) {
  if (!ids.length) return;
  await api.playContext({ sourceId, sourceName, trackIds: ids, index: Math.max(0, Math.min(ids.length - 1, index)) });
  const pl = usePlaylists.getState().byId(sourceId);
  if (pl?.eqPreset && useSettings.getState().autoEqMode === 'playlist' && EQ_PRESETS[pl.eqPreset]) {
    const eq = await api.getEq();
    if (eq.preset !== pl.eqPreset) {
      const next = { ...eq, preset: pl.eqPreset, bands: [...EQ_PRESETS[pl.eqPreset]] };
      await api.setEq(next);
      useEq.setState({ eq: next, loaded: true }); // keep the shared EQ store (panel + modal) in sync
      toast(`Авто-EQ: пресет ${pl.eqPreset}`);
    }
  }
}

/** Start index for a fresh context: random when shuffle is on, else the first track. */
export const startIndex = (n: number, shuffle = usePlayer.getState().shuffle) => (shuffle && n > 0 ? Math.floor(Math.random() * n) : 0);

/**
 * Play a whole playlist in its displayed order (the remembered column sort, no filter) — sidebar
 * double-click, menus, palette. `shuffle` true/false switches shuffle; omitted keeps the current mode.
 */
export async function playPlaylist(id: PlaylistId, shuffle?: boolean) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  const base = resolvePlaylistIds(p); if (!base.length) return;
  const sort = useSettings.getState().sorts[id];
  const ids = sort ? computeOrder(base, '', sort, getTrack).map((k) => base[k]) : base;
  if (shuffle !== undefined && shuffle !== usePlayer.getState().shuffle) {
    await api.setShuffle(shuffle);
    // The mode stays on for whatever is played next — say so, with a way back.
    if (shuffle) toast('Перемешивание включено', { label: 'Выключить', run: () => void api.setShuffle(false) });
  }
  await playTracks(ids, startIndex(ids.length, shuffle), p.id, p.name);
}

export const togglePlay = () => api.togglePlay();
export const seekBy = (delta: number) => api.seek(getPosition() + delta);
export const volumeBy = (delta: number) => { const s = usePlayer.getState(); return api.setVolume(Math.max(0, Math.min(1, s.volume + delta))); };
export const cycleRepeat = () => { const r = usePlayer.getState().repeat; return api.setRepeat(r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'); };

export async function toggleQueue(id: TrackId) {
  const q = usePlayer.getState().queue;
  if (q.includes(id)) await api.setQueue(q.filter((x) => x !== id));
  else { await api.enqueue([id]); }
}
export async function playNext(ids: TrackId[]) { await api.playNext(ids); toast(ids.length === 1 ? 'Сыграет следующим' : tracksDone(ids.length, 'сыграет следующим', 'сыграют следующими')); }
export async function enqueue(ids: TrackId[]) { await api.enqueue(ids); toast(ids.length === 1 ? 'Добавлено в очередь' : `${tracksDone(ids.length, 'добавлен', 'добавлено')} в очередь`); }

export function openPlaylist(id: PlaylistId) {
  useUi.setState({ activePlaylistId: id });
  useSettings.getState().set({ view: 'playlist', lastPlaylistId: id });
}

export async function addToPlaylist(id: PlaylistId, ids: TrackId[]) {
  const p = usePlaylists.getState().byId(id); if (!p || p.kind !== 'normal') return;
  const have = new Set(p.trackIds); const add = ids.filter((x) => !have.has(x));
  if (!add.length) { toast(`Уже в «${p.name}»`); return; }
  await usePlaylists.getState().edit(id, [...p.trackIds, ...add], `Добавление в «${p.name}»`);
  const t = add.length === 1 ? getTrack(add[0]) : null;
  toast(t ? `«${t.title}» добавлен в «${p.name}»` : `${tracksDone(add.length, 'добавлен', 'добавлено')} в «${p.name}»`, { label: 'Открыть', run: () => openPlaylist(id) });
}

/** Remove by row indices (handles duplicates correctly). */
export async function removeFromPlaylist(id: PlaylistId, indices: number[]) {
  const p = usePlaylists.getState().byId(id); if (!p || p.kind !== 'normal') return;
  const drop = new Set(indices);
  await usePlaylists.getState().edit(id, p.trackIds.filter((_, i) => !drop.has(i)), `Удаление из «${p.name}»`);
  toast(`${tracksDone(indices.length, 'убран', 'убрано')} из «${p.name}»`, { label: 'Отменить', run: () => void import('@/store/playlists').then((m) => m.undoPlaylistEdit()) });
}

export async function createPlaylist(ids: TrackId[] = []) {
  const name = await askInput('Новый плейлист', ids.length === 1 ? getTrack(ids[0])?.album ?? '' : '', 'Создать');
  if (!name?.trim()) return;
  const p = await api.createPlaylist(name.trim(), ids);
  await usePlaylists.getState().load();
  openPlaylist(p.id);
  toast(ids.length ? `Плейлист «${p.name}» создан: ${tracksWord(ids.length)}` : `Плейлист «${p.name}» создан`);
}

export async function renamePlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  const name = await askInput('Переименовать плейлист', p.name);
  if (name?.trim() && name.trim() !== p.name) { await api.renamePlaylist(id, name.trim()); await usePlaylists.getState().load(); }
}

export async function deletePlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  if (!(await askConfirm(`Удалить «${p.name}»?`, 'Плейлист будет удалён. Файлы на диске не трогаются.'))) return;
  await api.deletePlaylist(id); await usePlaylists.getState().load();
  if (useUi.getState().activePlaylistId === id) openPlaylist('all');
  toast(`Плейлист «${p.name}» удалён`);
}

/** Scroll the playlist view to a track and flash it (search jump / go-to-playing). */
export function revealTrack(trackId: TrackId, playlistId?: PlaylistId) {
  if (playlistId) openPlaylist(playlistId);
  else useSettings.getState().set({ view: 'playlist' });
  useUi.setState({ reveal: { trackId, at: Date.now() } });
}

export function goToPlaying() {
  const s = usePlayer.getState(); if (!s.trackId) return;
  const src = s.context?.sourceId;
  if (src?.startsWith('sp:')) { void import('@/features/spotify/actions').then((m) => m.goToPlayingSpotify(src, s.trackId!)); return; }
  const pl = src ? usePlaylists.getState().byId(src) : undefined;
  if (pl) { revealTrack(s.trackId, pl.id); return; }
  // Album / search / dropped files → the track's album page (the row is selected + flashed there).
  const t = getTrack(s.trackId); if (!t) return;
  openAlbum(t.albumId);
  useUi.setState({ reveal: { trackId: t.id, at: Date.now() } });
}

export function openAlbum(albumId: number) {
  const a = useLibrary.getState().albums.get(albumId);
  useSettings.getState().set({ view: 'library' });
  useUi.setState({ library: { artist: a?.artist ?? null, albumId } });
}

/**
 * First-run / settings: pick a folder with the native dialog and add it to the library roots.
 * The backend restarts its watcher and starts an incremental scan by itself (set_library_roots).
 */
export async function addLibraryFolder() {
  const folder = await api.pickFolder(); if (!folder) return;
  const roots = useLibrary.getState().roots;
  if (roots.some((r) => r.toLowerCase() === folder.toLowerCase())) { toast('Эта папка уже в библиотеке'); return; }
  const next = [...roots, folder];
  // the backend refuses Riff's own data / cover folders (and says why)
  try { await api.setLibraryRoots(next); } catch (e) { toast(String(e instanceof Error ? e.message : e)); return; }
  useLibrary.setState({ roots: next });
  toast('Папка добавлена — сканирую');
}
