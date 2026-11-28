/**
 * Listening features: «Радио по треку», «Очередь → плейлист», «Добавить текущий трек в плейлист…»,
 * shuffle flavour / auto-continue / crossfeed switches. UI entry points: commands.ts (palette), the track
 * context menu, Settings → «Звук» → «Воспроизведение» and Settings → «Наушники».
 */
import { api } from '@/api';
import type { CrossfeedLevel, ShuffleMode, TrackId } from '@/api/types';
import { addToPlaylist, createPlaylist, openPlaylist } from '@/actions';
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
  if (!seed || trackId < 0) { toast('Радио работает по трекам библиотеки'); return; }
  let similar: TrackId[] = [];
  try { similar = await api.similarTracks([trackId], RADIO_TRACKS - 1); } catch (e) { toast(`Не удалось собрать радио: ${String(e)}`); return; }
  if (!similar.length) { toast('Похожих треков не нашлось — библиотека ещё анализируется?'); return; }
  // An ordered mix (closest first); with shuffle on the engine shuffles it like any other context.
  await api.playContext({ sourceId: `radio:${trackId}`, sourceName: `Радио: ${seed.title}`, trackIds: [trackId, ...similar], index: 0 });
  toast(`Радио: ${seed.artist} — ${seed.title} · ${tracksWord(similar.length + 1)}`, { label: 'В плейлист', run: () => void createPlaylist([trackId, ...similar]) });
}

/** The track a palette command means: the one playing (or paused). */
export const currentTrackId = (): TrackId | null => { const id = usePlayer.getState().trackId; return id != null && id > 0 ? id : null; };

/** «Очередь → плейлист»: save the user queue (what is waiting, in order) as a new playlist. */
export async function saveQueueAsPlaylist() {
  const queue = usePlayer.getState().queue.filter((id) => id > 0); // Spotify tracks have no place in local playlists
  if (!queue.length) { toast('Очередь пуста'); return; }
  const stamp = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  const name = await askInput('Очередь → плейлист', `Очередь · ${stamp}`, 'Сохранить');
  if (!name?.trim()) return;
  const p = await api.createPlaylist(name.trim(), queue);
  await usePlaylists.getState().load();
  toast(`Плейлист «${p.name}» создан: ${tracksWord(queue.length)}`, { label: 'Открыть', run: () => openPlaylist(p.id) });
}

/** «Добавить текущий трек в плейлист…»: a small picker (the user's playlists + «Новый плейлист…») in the middle of the window. */
export function addCurrentToPlaylist() {
  const id = currentTrackId();
  const t = id != null ? getTrack(id) : undefined;
  if (!t) { toast('Сейчас ничего не играет'); return; }
  const normals = usePlaylists.getState().list.filter((p) => p.kind === 'normal');
  useUi.setState({
    menu: {
      kind: 'custom', x: Math.round(window.innerWidth / 2 - 125), y: Math.round(window.innerHeight * 0.28),
      title: `${t.artist} — ${t.title}`,
      items: [
        ...normals.map((p) => ({ label: p.name, hint: p.trackIds.includes(t.id) ? '✓' : undefined, run: () => void addToPlaylist(p.id, [t.id]) })),
        { label: 'Новый плейлист…', run: () => void createPlaylist([t.id]) },
      ],
    },
  });
}

// ---- settings switches (the settings live in the backend's audio.json; store/audio.ts is the UI's one mirror) ----

const toSound = { label: 'Настроить', run: () => openSettings('sound') };

export async function setShuffleMode(mode: ShuffleMode) {
  await patchAudio({ shuffleMode: mode });
  toast(`Перемешивание: ${shuffleModeLabel(mode).toLowerCase()}`, toSound);
}

export async function toggleAutoContinue() {
  const on = !(await audioSettings())?.autoContinue;
  await patchAudio({ autoContinue: on });
  toast(on ? 'Автопродолжение похожими: вкл' : 'Автопродолжение похожими: выкл', toSound);
}

export async function setCrossfeed(level: CrossfeedLevel) {
  const st = useHeadphones.getState();
  if (!st.s) await st.load();
  useHeadphones.getState().update({ crossfeed: level });
  toast(`Crossfeed: ${crossfeedLabel(level).toLowerCase()}`, { label: 'Настроить', run: () => openSettings('headphones') });
}
