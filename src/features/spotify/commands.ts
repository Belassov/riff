/** Commands owned by the Spotify view. */
import { registerCommands } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { loadAlbums, loadList, loadPlaylists, login, logout, useSpotify } from '@/store/spotify';
import { isPageKey, openSpotifyList, playSpotifyList } from './actions';

const on = () => useSettings.getState().spotifyEnabled;
const loggedIn = () => on() && !!useSpotify.getState().status?.loggedIn;
const inSpotify = () => useSettings.getState().view === 'spotify';

registerCommands([
  {
    id: 'view.toggleSpotify', title: 'Раздел Spotify вкл/выкл', group: 'Вид', keywords: 'spotify спотифай включить вкладка показать скрыть',
    run: () => { const s = useSettings.getState(); const on = !s.spotifyEnabled; s.set({ spotifyEnabled: on, ...(on ? {} : s.view === 'spotify' ? { view: 'playlist' as const } : {}) }); },
  },
  {
    id: 'view.spotify', title: 'Spotify', group: 'Навигация', keys: ['Ctrl+3'], keywords: 'спотифай стриминг', enabled: on,
    run: () => openSpotifyList(useSettings.getState().spotifyList || 'saved'),
  },
  { id: 'spotify.saved', title: 'Spotify: любимые треки', group: 'Навигация', keywords: 'spotify liked songs', enabled: loggedIn, run: () => openSpotifyList('saved') },
  { id: 'spotify.albums', title: 'Spotify: альбомы', group: 'Навигация', keywords: 'spotify albums', enabled: loggedIn, run: () => openSpotifyList('albums') },
  {
    id: 'spotify.search', title: 'Поиск в Spotify', group: 'Навигация', keywords: 'spotify найти', enabled: loggedIn,
    run: () => { openSpotifyList(useSettings.getState().spotifyList); requestAnimationFrame(() => { const el = document.querySelector<HTMLInputElement>('input[data-sp-search]'); el?.focus(); el?.select(); }); },
  },
  {
    id: 'spotify.playOpen', title: 'Spotify: слушать открытый список', group: 'Воспроизведение', enabled: () => loggedIn() && inSpotify() && !isPageKey(useSettings.getState().spotifyList),
    run: () => void playSpotifyList(useSettings.getState().spotifyList),
  },
  {
    id: 'spotify.refresh', title: 'Spotify: обновить', group: 'Библиотека', keywords: 'spotify reload sync', enabled: loggedIn,
    run: () => {
      void loadPlaylists(true);
      const k = useSettings.getState().spotifyList;
      if (k === 'albums') void loadAlbums(true); else if (!isPageKey(k)) void loadList(k, true);
    },
  },
  { id: 'spotify.login', title: 'Spotify: войти', group: 'Приложение', keywords: 'spotify login подключить', enabled: () => on() && !loggedIn(), run: () => { openSpotifyList('saved'); void login(false); } },
  { id: 'spotify.account', title: 'Spotify: аккаунт и качество', group: 'Приложение', keywords: 'spotify client id качество bitrate', enabled: loggedIn, run: () => openSpotifyList('account') },
  { id: 'spotify.logout', title: 'Spotify: выйти', group: 'Приложение', keywords: 'spotify logout', enabled: loggedIn, run: () => void logout() },
]);
