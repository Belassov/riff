/** Boot: fonts → settings/theme → library/playlists/player → render. */
import { createRoot } from 'react-dom/client';
import '@fontsource/oswald/cyrillic-600.css';
import '@fontsource/oswald/latin-600.css';
import '@fontsource/golos-text/cyrillic-400.css';
import '@fontsource/golos-text/latin-400.css';
import '@fontsource/golos-text/cyrillic-600.css';
import '@fontsource/golos-text/latin-600.css';
import '@fontsource/golos-text/cyrillic-700.css';
import '@fontsource/golos-text/latin-700.css';
import '@fontsource/rubik/cyrillic-800.css';
import '@fontsource/rubik/latin-800.css';
import '@fontsource/onest/cyrillic-400.css';
import '@fontsource/onest/latin-400.css';
import '@fontsource/onest/cyrillic-600.css';
import '@fontsource/onest/latin-600.css';
import '@fontsource/onest/cyrillic-700.css';
import '@fontsource/onest/latin-700.css';
import '@fontsource/tektur/cyrillic-700.css';
import '@fontsource/tektur/latin-700.css';
import '@fontsource/ibm-plex-sans/cyrillic-400.css';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/cyrillic-600.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-sans/cyrillic-700.css';
import '@fontsource/ibm-plex-sans/latin-700.css';
import '@fontsource/jetbrains-mono/cyrillic-400.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/cyrillic-600.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import './styles/base.css';
import { App } from './App';
import { api } from './api';
import { installHotkeys, setHotkeyOverrides } from './commands/registry';
import './commands';
import { applyMotion, applyTheme, subscribeDpr } from './lib/theme';
import { useLibrary } from './store/library';
import { loadPlayer, usePlayer } from './store/player';
import { usePlaylists } from './store/playlists';
import { flushSettings, loadSettings, useSettings } from './store/settings';
import { toast, useUi } from './store/ui';
import { addToPlaylist, playTracks } from './actions';
import { tracksWord } from './lib/format';

async function boot() {
  await loadSettings();
  const s = useSettings.getState();
  applyTheme(s.style, s.mode, s.density);
  applyMotion(s.animations);
  setHotkeyOverrides(s.hotkeys);
  useSettings.subscribe((n, p) => {
    if (n.style !== p.style || n.mode !== p.mode || n.density !== p.density) applyTheme(n.style, n.mode, n.density);
    if (n.hotkeys !== p.hotkeys) setHotkeyOverrides(n.hotkeys);
    if (n.animations !== p.animations) applyMotion(n.animations);
    if (n.customCovers !== p.customCovers) void api.setCustomCovers(n.customCovers);
  });
  void api.setCustomCovers(s.customCovers); // backend keeps its own copy (cover keys); sync on boot
  subscribeDpr(() => { const c = useSettings.getState(); applyTheme(c.style, c.mode, c.density); });
  await Promise.all([useLibrary.getState().load(), usePlaylists.getState().load(), loadPlayer()]);
  const last = s.lastPlaylistId;
  if (last && usePlaylists.getState().byId(last)) useUi.setState({ activePlaylistId: last });
  // Library navigation (artist + open album) survives restarts.
  const nav = s.libraryNav, lib = useLibrary.getState();
  useUi.setState({ library: { artist: nav.artist && lib.artists.some((a) => a.name === nav.artist) ? nav.artist : null, albumId: nav.albumId != null && lib.albums.has(nav.albumId) ? nav.albumId : null } });
  useUi.subscribe((n, p) => { if (n.library !== p.library) useSettings.getState().set({ libraryNav: n.library }); });
  installHotkeys();
  window.addEventListener('beforeunload', flushSettings);
  // Files dropped from Explorer: add to the open normal playlist, otherwise offer to play.
  api.on('files:dropped', ({ trackIds, play }) => {
    if (play || !trackIds.length) return;
    const pl = usePlaylists.getState().byId(useUi.getState().activePlaylistId);
    if (pl?.kind === 'normal' && useSettings.getState().view === 'playlist') void addToPlaylist(pl.id, trackIds);
    else toast(`${tracksWord(trackIds.length)} добавлено`, { label: 'Играть', run: () => void playTracks(trackIds, 0, 'files', 'Добавленные файлы') });
  });
  // Dev-only console handle (browser mock): window.riff.useLibrary.getState(), riff.actions.openPlaylist('all') …
  // Lets agents script and measure the UI without guessing Vite module URLs.
  if (import.meta.env.DEV) Object.assign(window, { riff: { api, useLibrary, usePlaylists, useSettings, useUi, usePlayer, actions: await import('./actions') } });
  createRoot(document.getElementById('root')!).render(<App />);
  // Show the native window only after first paint (no white flash). No-op in browser.
  requestAnimationFrame(() => requestAnimationFrame(() => { if (api.kind === 'tauri') void import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().show()); }));
}

void boot();
