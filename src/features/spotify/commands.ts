/** Commands owned by the Spotify view. */
import { t } from '@/i18n';
import { registerCommands } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { loadAlbums, loadList, loadPlaylists, login, logout, useSpotify } from '@/store/spotify';
import { isPageKey, openSpotifyList, playSpotifyList } from './actions';

const on = () => useSettings.getState().spotifyEnabled;
const loggedIn = () => on() && !!useSpotify.getState().status?.loggedIn;
const inSpotify = () => useSettings.getState().view === 'spotify';

registerCommands([
  {
    id: 'view.toggleSpotify', title: () => t('spotify.cmd.toggle'), group: 'view', keywords: () => t('spotify.cmd.toggleKw'),
    run: () => { const s = useSettings.getState(); const on = !s.spotifyEnabled; s.set({ spotifyEnabled: on, ...(on ? {} : s.view === 'spotify' ? { view: 'playlist' as const } : {}) }); },
  },
  {
    id: 'view.spotify', title: 'Spotify', group: 'navigation', keys: ['Ctrl+3'], keywords: () => t('spotify.cmd.openKw'), enabled: on,
    run: () => openSpotifyList(useSettings.getState().spotifyList || 'saved'),
  },
  { id: 'spotify.saved', title: () => t('spotify.cmd.saved'), group: 'navigation', keywords: () => t('spotify.cmd.savedKw'), enabled: loggedIn, run: () => openSpotifyList('saved') },
  { id: 'spotify.albums', title: () => t('spotify.cmd.albums'), group: 'navigation', keywords: () => t('spotify.cmd.albumsKw'), enabled: loggedIn, run: () => openSpotifyList('albums') },
  {
    id: 'spotify.search', title: () => t('spotify.cmd.search'), group: 'navigation', keywords: () => t('spotify.cmd.searchKw'), enabled: loggedIn,
    run: () => { openSpotifyList(useSettings.getState().spotifyList); requestAnimationFrame(() => { const el = document.querySelector<HTMLInputElement>('input[data-sp-search]'); el?.focus(); el?.select(); }); },
  },
  {
    id: 'spotify.playOpen', title: () => t('spotify.cmd.playOpen'), group: 'playback', enabled: () => loggedIn() && inSpotify() && !isPageKey(useSettings.getState().spotifyList),
    run: () => void playSpotifyList(useSettings.getState().spotifyList),
  },
  {
    id: 'spotify.refresh', title: () => t('spotify.cmd.refresh'), group: 'library', keywords: () => t('spotify.cmd.refreshKw'), enabled: loggedIn,
    run: () => {
      void loadPlaylists(true);
      const k = useSettings.getState().spotifyList;
      if (k === 'albums') void loadAlbums(true); else if (!isPageKey(k)) void loadList(k, true);
    },
  },
  { id: 'spotify.login', title: () => t('spotify.cmd.login'), group: 'app', keywords: () => t('spotify.cmd.loginKw'), enabled: () => on() && !loggedIn(), run: () => { openSpotifyList('saved'); void login(false); } },
  { id: 'spotify.account', title: () => t('spotify.cmd.account'), group: 'app', keywords: () => t('spotify.cmd.accountKw'), enabled: loggedIn, run: () => openSpotifyList('account') },
  { id: 'spotify.logout', title: () => t('spotify.cmd.logout'), group: 'app', keywords: () => t('spotify.cmd.logoutKw'), enabled: loggedIn, run: () => void logout() },
]);
