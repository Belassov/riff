/**
 * App-level operations shared by UI components and commands. Components call these instead of `api`
 * directly when the action has UX around it (toasts, undo, Auto-EQ, focus…).
 */
import { api } from '@/api';
import type { PlaylistId, TrackId } from '@/api/types';
import { getTrack, useLibrary } from '@/store/library';
import { getPosition, usePlayer } from '@/store/player';
import { resolvePlaylistIds, undoPlaylistEdit, usePlaylists } from '@/store/playlists';
import { useSettings } from '@/store/settings';
import { useEq } from '@/store/eq';
import { askConfirm, askInput, dismissToast, toast, useUi } from '@/store/ui';
import { EQ_PRESETS } from '@/lib/eq';
import { reportFailure } from '@/lib/fail';
import { tracksWord } from '@/lib/format';
import { t } from '@/i18n';
import { computeOrder } from '@/lib/search';
import { cancelScanFeedback, expectScanFeedback, rescanLibrary, scanFeedbackPending } from '@/features/header/scanFeedback';
import { volumeBy as stepVolume } from '@/features/transport/volumeStep';
import { notePlaylistUse } from '@/features/playlist/trackActions';
import { editQueue } from '@/features/nowplaying/queueActions';
import { queueMark } from '@/features/nowplaying/queueMarks';
import { withSpotify } from '@/features/spotify/activation';

let playRequest = 0;

/** Play `ids` starting at `index`; `sourceId` = playlist id / 'album:<id>' / 'search'. Applies Auto-EQ. */
export async function playTracks(ids: TrackId[], index: number, sourceId: string, sourceName: string) {
  if (!ids.length) return;
  const mine = ++playRequest;
  const eqRevision = useEq.getState().revision();
  await api.playContext({ sourceId, sourceName, trackIds: ids, index: Math.max(0, Math.min(ids.length - 1, index)) });
  const preset = usePlaylists.getState().byId(sourceId)?.eqPreset;
  if (mine !== playRequest || !preset || !EQ_PRESETS[preset] || useSettings.getState().autoEqMode !== 'playlist') return;
  if (eqRevision !== useEq.getState().revision()) return;
  await useEq.getState().applyPlaylistPreset(preset, () => mine === playRequest && useSettings.getState().autoEqMode === 'playlist',
    () => toast(t('app.toast.autoEqPreset', { preset })));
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

export async function toggleQueue(id: TrackId, seen = queueMark(usePlayer.getState(), id)?.newest ?? null) {
  await editQueue({ kind: 'setQueued', track: id, seen });
}
export async function playNext(ids: TrackId[]) {
  if ((await editQueue({ kind: 'insert', at: 'front', ids }))?.kind === 'applied') {
    toast(ids.length === 1 ? t('app.toast.playsNext') : t('app.toast.playsNextMany', { n: ids.length }));
  }
}
export async function enqueue(ids: TrackId[]) {
  if ((await editQueue({ kind: 'insert', at: 'end', ids }))?.kind === 'applied') {
    toast(ids.length === 1 ? t('app.toast.queued') : t('app.toast.queuedMany', { n: ids.length }));
  }
}

export function openPlaylist(id: PlaylistId) {
  useUi.setState({ activePlaylistId: id });
  useSettings.getState().set({ view: 'playlist', lastPlaylistId: id });
}

export async function addToPlaylist(id: PlaylistId, ids: TrackId[]) {
  const p = usePlaylists.getState().byId(id); if (!p || p.kind !== 'normal') return;
  notePlaylistUse(id); // the track menu's «Добавить в плейлист» lists recent targets first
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
  toast(t('app.toast.removedMany', { n: indices.length, name: p.name }), { label: t('common.action.undo'), run: () => void undoPlaylistEdit() });
}

export async function createPlaylist(ids: TrackId[] = []) {
  // Tracks of one album (a dropped album card, an album page selection) suggest the album's name.
  const album = ids.length ? getTrack(ids[0])?.album ?? '' : '';
  const oneAlbum = album !== '' && ids.every((id) => getTrack(id)?.album === album);
  const name = await askInput(t('app.playlist.newTitle'), oneAlbum ? album : '', t('app.playlist.create'));
  if (!name?.trim()) return;
  const p = await api.createPlaylist(name.trim(), ids);
  if (ids.length) notePlaylistUse(p.id);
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
  const s = usePlayer.getState();
  const trackId = s.trackId; if (!trackId) return;
  const src = s.context?.sourceId;
  if (src?.startsWith('sp:')) {
    void withSpotify(({ openSpotifyList }) => {
      openSpotifyList(src.slice(3));
      useUi.setState({ reveal: { trackId, at: Date.now() } });
    });
    return;
  }
  const pl = src ? usePlaylists.getState().byId(src) : undefined;
  if (pl) { revealTrack(trackId, pl.id); return; }
  // Album / search / dropped files → the track's album page (the row is selected + flashed there).
  const t = getTrack(trackId); if (!t) return;
  openAlbum(t.albumId);
  useUi.setState({ reveal: { trackId, at: Date.now() } });
}

export function openAlbum(albumId: number) {
  const a = useLibrary.getState().albums.get(albumId);
  useSettings.getState().set({ view: 'library' });
  useUi.setState({ library: { artist: a?.artist ?? null, albumId } });
}

/**
 * The library's artist page for `name` (now-playing links, menus). Library artists are album artists, so a track
 * artist that has no page of its own («A feat. B», a compilation track) opens the album artist that holds most of
 * that artist's tracks. Returns false (and says so) when nothing fits.
 */
export function openArtist(name: string): boolean {
  const lib = useLibrary.getState();
  const want = name.trim().toLocaleLowerCase();
  let page = lib.artists.find((a) => a.name === name)?.name
    ?? lib.artists.find((a) => a.name.trim().toLocaleLowerCase() === want)?.name;
  if (page == null && want) {
    const votes = new Map<string, number>();
    for (const tk of lib.tracks.values()) {
      if (tk.artist.trim().toLocaleLowerCase() !== want) continue;
      const al = lib.albums.get(tk.albumId);
      if (al) votes.set(al.artist, (votes.get(al.artist) ?? 0) + 1);
    }
    let best = 0;
    for (const [n, c] of votes) if (c > best) { best = c; page = n; }
  }
  if (page == null) { toast(t('app.toast.noArtistPage', { name: name || t('library.noArtist') })); return false; }
  useSettings.getState().set({ view: 'library' });
  useUi.setState({ library: { artist: page, albumId: null } });
  return true;
}

/** ♥ on / off for one track (transport, right panel, mini, fullscreen, `L`); the toast can take it back. */
export async function toggleLoved(id: TrackId) {
  const tk = getTrack(id);
  if (!tk || id < 0) return; // Spotify tracks (negative ids) have no library row
  const loved = !tk.loved;
  await api.setLoved(id, loved);
  // flipping ♥ back and forth: the newest state replaces the previous ♥ toast instead of stacking under it
  const said = [t('overlays.menu.lovedOne'), t('overlays.menu.unloved')];
  for (const x of useUi.getState().toasts) if (said.includes(x.text)) dismissToast(x.id);
  toast(loved ? said[0] : said[1], { label: t('common.action.undo'), run: () => void api.setLoved(id, !loved) });
}

/** `L` / palette: ♥ for the playing track. */
export function toggleLovedPlaying() {
  const id = usePlayer.getState().trackId;
  if (id == null || id < 0 || !getTrack(id)) { toast(t('overlays.toast.nothingPlaying')); return; }
  void toggleLoved(id);
}

/**
 * First-run / settings: pick a folder with the native dialog and add it to the library roots.
 * The backend restarts its watcher and starts an incremental scan by itself (set_library_roots).
 */
export async function addLibraryFolder() {
  try {
    const folder = await api.pickFolder();
    if (folder) await changeLibraryRoot(folder, true);
  } catch (e) { reportFailure('settings.failureTopics.roots', e, addLibraryFolder, 'load'); }
}

let rootsQueue = Promise.resolve();

export function changeLibraryRoot(path: string, add: boolean): Promise<void> {
  const run = async () => {
    const roots = useLibrary.getState().roots;
    const base = roots.filter((r) => r.toLowerCase() !== path.toLowerCase());
    const found = base.length !== roots.length;
    if (add && found) { toast(t('app.toast.folderAlready')); return; }
    if (!add && !found) return;
    const next = add ? [...roots, path] : base;
    // Capture the old track count before the backend starts its incremental scan.
    const scanId = add ? expectScanFeedback('folder') : null;
    try { await api.setLibraryRoots(next); }
    catch (e) {
      if (scanId !== null) cancelScanFeedback(scanId);
      reportFailure('settings.failureTopics.roots', e, () => changeLibraryRoot(path, add));
      return;
    }
    useLibrary.setState({ roots: next });
    if (scanId !== null) {
      if (scanFeedbackPending(scanId)) toast(t('app.toast.folderAdded'));
    } else {
      // The folder change was accepted. A scan failure may be retried independently.
      await rescanLibrary(false);
    }
  };
  rootsQueue = rootsQueue.then(run);
  return rootsQueue;
}
