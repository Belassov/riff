/** Commands owned by the Spotify view. */
import { t } from '@/i18n';
import { registerCommands } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { spotifyLoggedIn, withSpotify } from './activation';
import { isPageKey, selectSpotifyList } from './navigation';

const on = () => useSettings.getState().spotifyEnabled;
const loggedIn = () => on() && spotifyLoggedIn();
const inSpotify = () => useSettings.getState().view === 'spotify';

registerCommands([
  {
    id: 'view.toggleSpotify', title: () => t('spotify.cmd.toggle'), group: 'view', keywords: () => t('spotify.cmd.toggleKw'),
    run: () => { const s = useSettings.getState(); const on = !s.spotifyEnabled; s.set({ spotifyEnabled: on, ...(on ? {} : s.view === 'spotify' ? { view: 'playlist' as const } : {}) }); },
  },
  {
    id: 'view.spotify', title: 'Spotify', group: 'navigation', keys: ['Ctrl+3'], keywords: () => t('spotify.cmd.openKw'), enabled: on,
    run: () => {
      const key = useSettings.getState().spotifyList || 'saved';
      selectSpotifyList(key);
      return withSpotify(({ loadSpotifyList }) => {
        const { view, spotifyList } = useSettings.getState();
        if (view === 'spotify' && spotifyList === key) loadSpotifyList(key);
      });
    },
  },
  { id: 'spotify.saved', title: () => t('spotify.cmd.saved'), group: 'navigation', keywords: () => t('spotify.cmd.savedKw'), enabled: loggedIn, run: () => withSpotify(({ openSpotifyList }) => openSpotifyList('saved')) },
  { id: 'spotify.albums', title: () => t('spotify.cmd.albums'), group: 'navigation', keywords: () => t('spotify.cmd.albumsKw'), enabled: loggedIn, run: () => withSpotify(({ openSpotifyList }) => openSpotifyList('albums')) },
  {
    id: 'spotify.search', title: () => t('spotify.cmd.search'), group: 'navigation', keywords: () => t('spotify.cmd.searchKw'), enabled: loggedIn,
    run: () => withSpotify(({ openSpotifyList }) => {
      openSpotifyList(useSettings.getState().spotifyList);
      requestAnimationFrame(() => { const el = document.querySelector<HTMLInputElement>('input[data-sp-search]'); el?.focus(); el?.select(); });
    }),
  },
  {
    id: 'spotify.playOpen', title: () => t('spotify.cmd.playOpen'), group: 'playback', enabled: () => loggedIn() && inSpotify() && !isPageKey(useSettings.getState().spotifyList),
    run: () => withSpotify(({ playSpotifyList }) => playSpotifyList(useSettings.getState().spotifyList)),
  },
  {
    id: 'spotify.refresh', title: () => t('spotify.cmd.refresh'), group: 'library', keywords: () => t('spotify.cmd.refreshKw'), enabled: loggedIn,
    run: () => withSpotify(({ loadPlaylists, loadAlbums, loadList }) => {
      void loadPlaylists(true);
      const k = useSettings.getState().spotifyList;
      if (k === 'albums') void loadAlbums(true); else if (!isPageKey(k)) void loadList(k, true);
    }),
  },
  { id: 'spotify.login', title: () => t('spotify.cmd.login'), group: 'app', keywords: () => t('spotify.cmd.loginKw'), enabled: () => on() && !loggedIn(), run: () => withSpotify(({ openSpotifyList, login }) => { openSpotifyList('saved'); return login(false); }) },
  { id: 'spotify.account', title: () => t('spotify.cmd.account'), group: 'app', keywords: () => t('spotify.cmd.accountKw'), enabled: loggedIn, run: () => withSpotify(({ openSpotifyList }) => openSpotifyList('account')) },
  { id: 'spotify.logout', title: () => t('spotify.cmd.logout'), group: 'app', keywords: () => t('spotify.cmd.logoutKw'), enabled: loggedIn, run: () => withSpotify(({ logout }) => logout()) },
]);
