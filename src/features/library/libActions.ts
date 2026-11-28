/**
 * Library actions with UX: play / shuffle / queue an artist, artist radio, shuffle an album. Used by the artist
 * page header, the album menu (overlays/ContextMenu.tsx) and the library commands.
 */
import { api } from '@/api';
import type { TrackId } from '@/api/types';
import { enqueue, playNext, playTracks, startIndex } from '@/actions';
import { t } from '@/i18n';
import { tracksWord } from '@/lib/format';
import { useLibrary } from '@/store/library';
import { usePlayer } from '@/store/player';
import { toast } from '@/store/ui';

/** Source id of an artist context (the palette's Shift+Enter on an artist uses the same one). */
export const artistSource = (name: string) => `artist:${name}`;

/** The artist's albums oldest → newest (no year last, then by title), tracks in album order. */
export function artistTrackIds(name: string): TrackId[] {
  const { artists, albums } = useLibrary.getState();
  const ids = artists.find((a) => a.name === name)?.albumIds ?? [];
  const list = ids.map((id) => albums.get(id)!).filter(Boolean);
  list.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title));
  return list.flatMap((a) => a.trackIds);
}

/** Play `ids` with shuffle switched on (it stays on for what plays next — the toast says so, with a way back). */
export async function playShuffled(ids: TrackId[], sourceId: string, sourceName: string) {
  if (!ids.length) return;
  if (!usePlayer.getState().shuffle) {
    await api.setShuffle(true);
    toast(t('app.toast.shuffleOn'), { label: t('app.toast.turnOff'), run: () => void api.setShuffle(false) });
  }
  await playTracks(ids, startIndex(ids.length, true), sourceId, sourceName);
}

export function playArtist(name: string, shuffle = false) {
  const ids = artistTrackIds(name);
  return shuffle ? playShuffled(ids, artistSource(name), name) : playTracks(ids, startIndex(ids.length), artistSource(name), name);
}
export const enqueueArtist = (name: string) => { const ids = artistTrackIds(name); return ids.length ? enqueue(ids) : undefined; };
export const playArtistNext = (name: string) => { const ids = artistTrackIds(name); return ids.length ? playNext(ids) : undefined; };

/** Tracks in an artist radio; about every third one is the artist's own. */
const RADIO_LEN = 50, OWN_EVERY = 3;

/**
 * «Радио по исполнителю»: the artist's tracks (most played first, then the rest in random order) mixed with
 * library tracks that sound like them — one of the artist's every third track.
 */
export async function playArtistRadio(name: string) {
  const tracks = useLibrary.getState().tracks;
  const own = artistTrackIds(name).filter((id) => !tracks.get(id)?.missing);
  if (!own.length) return;
  const shuffled = own.map((id) => ({ id, k: (tracks.get(id)?.playCount ?? 0) + Math.random() })).sort((a, b) => b.k - a.k).map((x) => x.id);
  const ownN = Math.min(shuffled.length, Math.ceil(RADIO_LEN / OWN_EVERY));
  let similar: TrackId[] = [];
  try { similar = await api.similarTracks(shuffled.slice(0, 8), RADIO_LEN - ownN, own); } catch (e) { toast(t('listening.toast.radioFailed', { err: String(e) })); return; }
  if (!similar.length) { toast(t('listening.toast.radioNoSimilar')); return; }
  const mix: TrackId[] = [];
  let o = 0, s = 0;
  while (o < ownN || s < similar.length) {
    if (o < ownN && (mix.length % OWN_EVERY === 0 || s >= similar.length)) mix.push(shuffled[o++]);
    else mix.push(similar[s++]);
  }
  await api.playContext({ sourceId: `radio:${artistSource(name)}`, sourceName: t('listening.radio.sourceName', { title: name }), trackIds: mix, index: 0 });
  toast(t('library.toast.artistRadio', { artist: name, tracks: tracksWord(mix.length) }));
}
