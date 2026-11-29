/**
 * Listening features: «Радио по треку», «Очередь → плейлист», «Добавить текущий трек в плейлист…»,
 * shuffle flavour / auto-continue / crossfeed switches. UI entry points: commands.ts (palette), the track
 * context menu, Settings → «Звук» → «Воспроизведение» and Settings → «Наушники».
 */
import { api } from '@/api';
import type { CrossfeedLevel, ShuffleMode, TrackId } from '@/api/types';
import { addToPlaylist, createPlaylist, openPlaylist } from '@/actions';
import { fmtDate, lower, t } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { getTrack } from '@/store/library';
import { useHeadphones } from '@/store/headphones';
import { usePlayer } from '@/store/player';
import { usePlaylists } from '@/store/playlists';
import { askInput, toast, useUi } from '@/store/ui';
import { openSettings } from '@/features/overlays/settingsNav';
import { audioSettings, patchAudio } from '@/store/audio';
import { crossfeedLabel, shuffleModeLabel } from './labels';

/** Tracks in a radio mix (the seed + similar ones). */
export const RADIO_TRACKS = 50;

/** «Радио по треку»: the seed, then tracks that sound like it — played as its own context. */
export async function playRadio(trackId: TrackId) {
  const seed = getTrack(trackId);
  if (!seed || trackId < 0) { toast(t('listening.toast.radioNeedsLibrary')); return; }
  let similar: TrackId[] = [];
  try { similar = await api.similarTracks([trackId], RADIO_TRACKS - 1); } catch (e) { toast(t('listening.toast.radioFailed', { err: String(e) })); return; }
  if (!similar.length) { toast(t('listening.toast.radioNoSimilar')); return; }
  // An ordered mix (closest first); with shuffle on the engine shuffles it like any other context.
  await api.playContext({ sourceId: `radio:${trackId}`, sourceName: t('listening.radio.sourceName', { title: seed.title }), trackIds: [trackId, ...similar], index: 0 });
  toast(t('listening.toast.radioStarted', { artist: seed.artist, title: seed.title, tracks: tracksWord(similar.length + 1) }), { label: t('listening.radio.toPlaylist'), run: () => void createPlaylist([trackId, ...similar]) });
}

/** The track a palette command means: the one playing (or paused). */
export const currentTrackId = (): TrackId | null => { const id = usePlayer.getState().trackId; return id != null && id > 0 ? id : null; };

/** «Очередь → плейлист»: save the user queue (what is waiting, in order) as a new playlist. */
export async function saveQueueAsPlaylist() {
  const queue = usePlayer.getState().queue.filter((id) => id > 0); // Spotify tracks have no place in local playlists
  if (!queue.length) { toast(t('listening.toast.queueEmpty')); return; }
  const stamp = fmtDate(new Date(), { day: 'numeric', month: 'long' });
  const name = await askInput(t('listening.queue.dialogTitle'), t('listening.queue.defaultName', { date: stamp }), t('listening.queue.save'));
  if (!name?.trim()) return;
  const p = await api.createPlaylist(name.trim(), queue);
  await usePlaylists.getState().load();
  toast(t('listening.toast.playlistCreated', { name: p.name, tracks: tracksWord(queue.length) }), { label: t('common.action.open'), run: () => openPlaylist(p.id) });
}

/** «Добавить текущий трек в плейлист…»: a small picker (the user's playlists + «Новый плейлист…») in the middle of the window. */
export function addCurrentToPlaylist(anchor?: { x: number; y: number }) {
  const id = currentTrackId();
  const tr = id != null ? getTrack(id) : undefined;
  if (!tr) { toast(t('listening.toast.nothingPlaying')); return; }
  const normals = usePlaylists.getState().list.filter((p) => p.kind === 'normal');
  useUi.setState({
    menu: {
      kind: 'custom', x: anchor ? Math.round(anchor.x) : Math.round(window.innerWidth / 2 - 125), y: anchor ? Math.round(anchor.y) : Math.round(window.innerHeight * 0.28),
      title: `${tr.artist} — ${tr.title}`,
      items: [
        ...normals.map((p) => ({ label: p.name, hint: p.trackIds.includes(tr.id) ? '✓' : undefined, run: () => void addToPlaylist(p.id, [tr.id]) })),
        { label: t('listening.queue.newPlaylist'), run: () => void createPlaylist([tr.id]) },
      ],
    },
  });
}

// ---- settings switches (the settings live in the backend's audio.json; store/audio.ts is the UI's one mirror) ----

const toSound = () => ({ label: t('common.action.configure'), run: () => openSettings('sound') });

export async function setShuffleMode(mode: ShuffleMode) {
  await patchAudio({ shuffleMode: mode }, () => toast(t('listening.toast.shuffle', { mode: lower(shuffleModeLabel(mode)) }), toSound()));
}

export async function toggleAutoContinue() {
  const settings = await audioSettings();
  if (!settings) return;
  const on = !settings.autoContinue;
  await patchAudio({ autoContinue: on }, () => toast(t(on ? 'listening.toast.autoContinueOn' : 'listening.toast.autoContinueOff'), toSound()));
}

export async function setCrossfeed(level: CrossfeedLevel) {
  const st = useHeadphones.getState();
  if (!st.s) await st.load();
  useHeadphones.getState().update({ crossfeed: level }, false, () => {
    toast(t('listening.toast.crossfeed', { level: lower(crossfeedLabel(level)) }), { label: t('common.action.configure'), run: () => openSettings('headphones') });
  });
}
