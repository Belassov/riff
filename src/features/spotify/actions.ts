/** Spotify view operations (navigation + playback of Spotify lists). */
import { api } from '@/api';
import { t } from '@/i18n';
import type { TrackId } from '@/api/types';
import { playTracks, startIndex } from '@/actions';
import { useSettings } from '@/store/settings';
import { loadAlbums, loadList, spSourceId, useSpotify } from '@/store/spotify';
import { useUi } from '@/store/ui';

/** Keys that are pages, not track lists. */
export const isPageKey = (key: string) => key === 'albums' || key === 'search' || key === 'account';

export function openSpotifyList(key: string) {
  useSettings.getState().set({ view: 'spotify', spotifyList: key });
  if (key === 'albums') void loadAlbums();
  else if (!isPageKey(key)) void loadList(key);
}

/** Display name of a list key. */
export function listTitle(key: string): string {
  if (key === 'saved') return t('spotify.list.saved');
  if (key === 'search') return t('spotify.list.search');
  const s = useSpotify.getState();
  if (key.startsWith('playlist:')) return s.playlists.find((p) => `playlist:${p.id}` === key)?.name ?? s.titles[key]?.name ?? t('spotify.list.playlist');
  return s.titles[key]?.name ?? 'Spotify';
}

export function listIds(key: string): TrackId[] {
  const s = useSpotify.getState();
  if (key === 'search') return s.search.result?.trackIds ?? [];
  return s.lists[key]?.ids ?? [];
}

/** Play a whole list; `shuffle` true/false switches shuffle, omitted keeps the mode. */
export async function playSpotifyList(key: string, shuffle?: boolean) {
  if (!isPageKey(key) && !useSpotify.getState().lists[key]) await loadList(key);
  const ids = listIds(key); if (!ids.length) return;
  if (shuffle !== undefined) await api.setShuffle(shuffle);
  await playTracks(ids, startIndex(ids.length, shuffle), spSourceId(key), listTitle(key));
}

/** Remember the name of an album/artist/playlist list opened from search or the albums grid. */
export function nameList(key: string, kind: 'album' | 'artist' | 'playlist', name: string, sub?: string) {
  useSpotify.setState((s) => ({ titles: { ...s.titles, [key]: { kind, name, sub } } }));
}

/** «Перейти к играющему» for a Spotify context (sourceId `sp:<key>`). Returns false if not Spotify. */
export function goToPlayingSpotify(sourceId: string | undefined, trackId: TrackId): boolean {
  if (!sourceId?.startsWith('sp:')) return false;
  openSpotifyList(sourceId.slice(3));
  useUi.setState({ reveal: { trackId, at: Date.now() } });
  return true;
}
