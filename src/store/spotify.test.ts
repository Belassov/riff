import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SpList, SpStatus } from '@/api/spotify';
import { deferred } from '@/lib/testDeferred';
import { useSettings } from './settings';
import { loadAlbums, loadList, loadPlaylists, resetSpotifyStatus, setSpotifyBitrate, useSpotify } from './spotify';
import { dismissToast, useUi } from './ui';

const spotify = vi.hoisted(() => ({ list: vi.fn(), playlists: vi.fn(), savedAlbums: vi.fn(), setBitrate: vi.fn(), status: vi.fn() }));
vi.mock('@/api/spotify', () => ({ spotify }));
vi.mock('@/api', () => ({ api: { on: () => () => {} } }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  useSettings.setState({ spotifyEnabled: true });
});
afterEach(() => {
  resetSpotifyStatus();
  for (const { id } of useUi.getState().toasts) dismissToast(id);
  useSpotify.setState(useSpotify.getInitialState(), true);
  useSettings.setState({ spotifyEnabled: false });
  vi.restoreAllMocks();
});

const list = (key: string, id: number): SpList => ({ key, trackIds: [id], tracks: [], fetchedAt: -id, refreshing: false });

it('uses only the newest response per list and keeps the newer in-flight entry when an old request finishes', async () => {
  const old = deferred<SpList>(), forced = deferred<SpList>(), newer = deferred<SpList>(), independent = deferred<SpList>();
  spotify.list.mockReturnValueOnce(old.promise).mockReturnValueOnce(forced.promise).mockReturnValueOnce(independent.promise).mockReturnValueOnce(newer.promise);
  const first = loadList('saved');
  const refresh = loadList('saved', true);
  const other = loadList('playlist:one');
  forced.resolve(list('saved', -2));
  await refresh;
  expect(useSpotify.getState().lists.saved.ids).toEqual([-2]);
  const next = loadList('saved');
  old.resolve(list('saved', -1));
  await first;
  expect(useSpotify.getState().lists.saved).toMatchObject({ ids: [-2], loading: true, error: null });
  expect(loadList('saved')).toBe(next);
  newer.resolve(list('saved', -3));
  independent.resolve(list('playlist:one', -4));
  await Promise.all([next, other]);
  expect(useSpotify.getState().lists.saved.ids).toEqual([-3]);
  expect(useSpotify.getState().lists['playlist:one'].ids).toEqual([-4]);
  expect(spotify.list).toHaveBeenCalledTimes(4);
});

it('keeps cached albums and reports playlist and album failures independently', async () => {
  const album = { id: 'one', name: 'Album', artist: 'Artist', year: null, coverKey: null, total: 12 };
  useSpotify.setState({ albums: [album] });
  spotify.playlists.mockRejectedValueOnce('playlist network fault').mockResolvedValueOnce([]);
  spotify.savedAlbums.mockRejectedValueOnce('album network fault');
  await Promise.all([loadPlaylists(), loadAlbums()]);
  expect(useSpotify.getState()).toMatchObject({ albums: [album], albumsFailed: true, playlistsFailed: true });
  await loadPlaylists(true);
  expect(useSpotify.getState()).toMatchObject({ albums: [album], albumsFailed: true, playlistsFailed: false });
});

const status = (bitrate: number): SpStatus => ({ loggedIn: true, loggingIn: false, user: null, clientId: null,
  clientIdConnected: false, bitrate, streaming: 'idle', error: null });

it('re-reads bitrate after a failed write and retries a status failure without another write', async () => {
  useSpotify.setState({ status: status(320) });
  spotify.setBitrate.mockRejectedValueOnce('write fault');
  spotify.status.mockRejectedValueOnce('read fault').mockResolvedValueOnce(status(320));
  await setSpotifyBitrate(96);
  await vi.waitFor(() => expect(useUi.getState().toasts.at(-1)?.text).toBe('Не удалось загрузить: состояние аккаунта Spotify'));
  expect(useUi.getState().toasts.some((x) => x.text === 'Не удалось сохранить: качество звука Spotify')).toBe(true);
  useUi.getState().toasts.at(-1)?.action?.run();
  await vi.waitFor(() => expect(spotify.status).toHaveBeenCalledTimes(2));
  expect(useSpotify.getState().status?.bitrate).toBe(320);
  expect(spotify.setBitrate).toHaveBeenCalledOnce();
});
