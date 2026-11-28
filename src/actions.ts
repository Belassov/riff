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
import { tracksWord } from '@/lib/format';
import { t } from '@/i18n';
import { computeOrder } from '@/lib/search';
import { cancelScanFeedback, expectScanFeedback, scanFeedbackPending } from '@/features/header/scanFeedback';
import { volumeBy as stepVolume } from '@/features/transport/volumeStep';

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
      toast(t('app.toast.autoEqPreset', { preset: pl.eqPreset }));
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
    if (shuffle) toast(t('app.toast.shuffleOn'), { label: t('app.toast.turnOff'), run: () => void api.setShuffle(false) });
  }
  await playTracks(ids, startIndex(ids.length, shuffle), p.id, p.name);
}

export const togglePlay = () => api.togglePlay();
export const seekBy = (delta: number) => api.seek(getPosition() + delta);
/** Ctrl+↑ / ↓: steps add up even before the engine has answered the previous one (`transport/volumeStep.ts`). */
export const volumeBy = (delta: number) => { stepVolume(delta); };
export const cycleRepeat = () => { const r = usePlayer.getState().repeat; return api.setRepeat(r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'); };

export async function toggleQueue(id: TrackId) {
  const q = usePlayer.getState().queue;
  if (q.includes(id)) await api.setQueue(q.filter((x) => x !== id));
  else { await api.enqueue([id]); }
}
export async function playNext(ids: TrackId[]) { await api.playNext(ids); toast(ids.length === 1 ? t('app.toast.playsNext') : t('app.toast.playsNextMany', { n: ids.length })); }
export async function enqueue(ids: TrackId[]) { await api.enqueue(ids); toast(ids.length === 1 ? t('app.toast.queued') : t('app.toast.queuedMany', { n: ids.length })); }

export function openPlaylist(id: PlaylistId) {
  useUi.setState({ activePlaylistId: id });
  useSettings.getState().set({ view: 'playlist', lastPlaylistId: id });
}

export async function addToPlaylist(id: PlaylistId, ids: TrackId[]) {
  const p = usePlaylists.getState().byId(id); if (!p || p.kind !== 'normal') return;
  const have = new Set(p.trackIds); const add = ids.filter((x) => !have.has(x));
  if (!add.length) { toast(t('app.toast.alreadyIn', { name: p.name })); return; }
  await usePlaylists.getState().edit(id, [...p.trackIds, ...add], t('app.history.addTo', { name: p.name }));
  const one = add.length === 1 ? getTrack(add[0]) : null;
  toast(one ? t('app.toast.addedOne', { title: one.title, name: p.name }) : t('app.toast.addedMany', { n: add.length, name: p.name }), { label: t('common.action.open'), run: () => openPlaylist(id) });
}

/** Remove by row indices (handles duplicates correctly). */
export async function removeFromPlaylist(id: PlaylistId, indices: number[]) {
  const p = usePlaylists.getState().byId(id); if (!p || p.kind !== 'normal') return;
  const drop = new Set(indices);
  await usePlaylists.getState().edit(id, p.trackIds.filter((_, i) => !drop.has(i)), t('app.history.removeFrom', { name: p.name }));
  toast(t('app.toast.removedMany', { n: indices.length, name: p.name }), { label: t('common.action.undo'), run: () => void import('@/store/playlists').then((m) => m.undoPlaylistEdit()) });
}

export async function createPlaylist(ids: TrackId[] = []) {
  const name = await askInput(t('app.playlist.newTitle'), ids.length === 1 ? getTrack(ids[0])?.album ?? '' : '', t('app.playlist.create'));
  if (!name?.trim()) return;
  const p = await api.createPlaylist(name.trim(), ids);
  await usePlaylists.getState().load();
  openPlaylist(p.id);
  toast(ids.length ? t('app.toast.playlistCreatedWith', { name: p.name, count: tracksWord(ids.length) }) : t('app.toast.playlistCreated', { name: p.name }));
}

export async function renamePlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  const name = await askInput(t('app.playlist.renameTitle'), p.name);
  if (name?.trim() && name.trim() !== p.name) { await api.renamePlaylist(id, name.trim()); await usePlaylists.getState().load(); }
}

export async function deletePlaylist(id: PlaylistId) {
  const p = usePlaylists.getState().byId(id); if (!p) return;
  if (!(await askConfirm(t('app.playlist.deleteTitle', { name: p.name }), t('app.playlist.deleteText')))) return;
  await api.deletePlaylist(id); await usePlaylists.getState().load();
  if (useUi.getState().activePlaylistId === id) openPlaylist('all');
  toast(t('app.toast.playlistDeleted', { name: p.name }));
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
  if (roots.some((r) => r.toLowerCase() === folder.toLowerCase())) { toast(t('app.toast.folderAlready')); return; }
  const next = [...roots, folder];
  // the backend refuses Riff's own data / cover folders (and says why)
  // (before the request: the scan of a small folder can finish before this function continues)
  expectScanFeedback('folder');
  try { await api.setLibraryRoots(next); } catch (e) { cancelScanFeedback(); toast(String(e instanceof Error ? e.message : e)); return; }
  useLibrary.setState({ roots: next });
  // Still scanning → say so; a scan that is already over has announced its result instead.
  if (scanFeedbackPending()) toast(t('app.toast.folderAdded'));
}
