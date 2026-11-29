/** Boot: fonts → settings and initial data in parallel → theme → render. */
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
// Swiss
import '@fontsource/wix-madefor-display/cyrillic-800.css';
import '@fontsource/wix-madefor-display/latin-800.css';
import '@fontsource/wix-madefor-text/cyrillic-400.css';
import '@fontsource/wix-madefor-text/latin-400.css';
import '@fontsource/wix-madefor-text/cyrillic-600.css';
import '@fontsource/wix-madefor-text/latin-600.css';
import '@fontsource/wix-madefor-text/cyrillic-700.css';
import '@fontsource/wix-madefor-text/latin-700.css';
// Phantom
import '@fontsource/fira-sans-extra-condensed/cyrillic-800-italic.css';
import '@fontsource/fira-sans-extra-condensed/latin-800-italic.css';
import '@fontsource/fira-sans-condensed/cyrillic-400.css';
import '@fontsource/fira-sans-condensed/latin-400.css';
import '@fontsource/fira-sans-condensed/cyrillic-600.css';
import '@fontsource/fira-sans-condensed/latin-600.css';
import '@fontsource/fira-sans-condensed/cyrillic-700.css';
import '@fontsource/fira-sans-condensed/latin-700.css';
// Vinyl
import '@fontsource/playfair-display/cyrillic-700.css';
import '@fontsource/playfair-display/latin-700.css';
import '@fontsource/commissioner/cyrillic-400.css';
import '@fontsource/commissioner/latin-400.css';
import '@fontsource/commissioner/cyrillic-600.css';
import '@fontsource/commissioner/latin-600.css';
import '@fontsource/commissioner/cyrillic-700.css';
import '@fontsource/commissioner/latin-700.css';
// Midnight
import '@fontsource/comfortaa/cyrillic-700.css';
import '@fontsource/comfortaa/latin-700.css';
import '@fontsource/manrope/cyrillic-400.css';
import '@fontsource/manrope/latin-400.css';
import '@fontsource/manrope/cyrillic-600.css';
import '@fontsource/manrope/latin-600.css';
import '@fontsource/manrope/cyrillic-700.css';
import '@fontsource/manrope/latin-700.css';
// Mono
import '@fontsource/martian-mono/cyrillic-600.css';
import '@fontsource/martian-mono/latin-600.css';
import '@fontsource/literata/cyrillic-400.css';
import '@fontsource/literata/latin-400.css';
import '@fontsource/literata/cyrillic-600.css';
import '@fontsource/literata/latin-600.css';
import '@fontsource/literata/cyrillic-700.css';
import '@fontsource/literata/latin-700.css';
// Numbers, time, labels — every style
import '@fontsource/jetbrains-mono/cyrillic-400.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/cyrillic-600.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import './styles/base.css';
import { App } from './App';
import { api } from './api';
import * as commands from './commands/registry';
import { installWheelScroll } from './lib/wheelScroll';
import './commands';
import { applyMotion, applyTheme, subscribeDpr } from './lib/theme';
import { useEq } from './store/eq';
import { useHeadphones } from './store/headphones';
import { useLibrary } from './store/library';
import { loadPlayer, usePlayer } from './store/player';
import { relocalizePlaylists, usePlaylists } from './store/playlists';
import { flushSettings, loadSettings, useSettings } from './store/settings';
import { toast, useUi } from './store/ui';
import * as actions from './actions';
import { t } from './i18n';
import { coverKeepStats } from './lib/coverKeep';
import { initZoom } from './lib/zoom';
import { migrateTimeMode } from './features/transport/timeMode';
import { FILES_ADDED } from './features/nowplaying/contextName';
import { initLanguageEarly, switchLanguage } from './i18n/boot';
import * as i18n from './i18n';
import { startSpotify } from './features/spotify/activation';

async function boot() {
  // These snapshots have no UI settings dependency. Join the requests so any rejection reaches showFatal.
  const initialData = Promise.all([useLibrary.getState().load(), usePlaylists.getState().load(), loadPlayer()]);
  await Promise.all([loadSettings().then(startSpotify), initialData]);
  migrateTimeMode();
  initZoom();
  const s = useSettings.getState();
  applyTheme(s.style, s.mode, s.density);
  applyMotion(s.animations);
  commands.setHotkeyOverrides(s.hotkeys);
  useSettings.subscribe((n, p) => {
    if (n.style !== p.style || n.mode !== p.mode || n.density !== p.density) applyTheme(n.style, n.mode, n.density);
    if (n.hotkeys !== p.hotkeys) commands.setHotkeyOverrides(n.hotkeys);
    if (n.animations !== p.animations) applyMotion(n.animations);
    if (n.customCovers !== p.customCovers) void api.setCustomCovers(n.customCovers);
    if (n.language !== p.language) void switchLanguage(n.language).then(relocalizePlaylists); // instant, no restart (src/i18n/boot.ts)
  });
  void api.setCustomCovers(s.customCovers); // backend keeps its own copy (cover keys); sync on boot
  subscribeDpr(() => { const c = useSettings.getState(); applyTheme(c.style, c.mode, c.density); });
  const last = s.lastPlaylistId;
  if (last && usePlaylists.getState().byId(last)) useUi.setState({ activePlaylistId: last });
  // Library navigation (artist + open album) survives restarts.
  const nav = s.libraryNav, lib = useLibrary.getState();
  useUi.setState({ library: { artist: nav.artist && lib.artists.some((a) => a.name === nav.artist) ? nav.artist : null, albumId: nav.albumId != null && lib.albums.has(nav.albumId) ? nav.albumId : null } });
  useUi.subscribe((n, p) => { if (n.library !== p.library) useSettings.getState().set({ libraryNav: n.library }); });
  commands.installHotkeys();
  installWheelScroll();
  window.addEventListener('beforeunload', flushSettings);
  document.addEventListener('visibilitychange', () => { if (document.hidden) void flushSettings(); });
  // Files dropped from Explorer: add to the open normal playlist, otherwise offer to play.
  api.on('files:dropped', ({ trackIds, play }) => {
    if (play || !trackIds.length) return;
    const pl = usePlaylists.getState().byId(useUi.getState().activePlaylistId);
    if (pl?.kind === 'normal' && useSettings.getState().view === 'playlist') void actions.addToPlaylist(pl.id, trackIds);
    else toast(t('app.toast.filesAdded', { n: trackIds.length }), { label: t('common.action.play'), run: () => void actions.playTracks(trackIds, 0, FILES_ADDED, t('app.toast.filesSource')) });
  });
  // A scan could not read some folders / files (drive dropped, access denied): nothing was removed for them.
  api.on('library:scanIssues', () => toast(t('app.toast.scanIssues')));
  // Dev-only console handle (browser mock): window.riff.useLibrary.getState(), riff.actions.openPlaylist('all') …
  // Lets agents script and measure the UI without guessing Vite module URLs.
  // E2E test instances (RIFF_TEST_MODE=1 → the backend sets window.__RIFF_TEST_MODE__, see src-tauri/src/testmode.rs)
  // get the same handle as `window.riff` and `window.__riffTest` (+ the command registry and boot timing).
  const testMode = (window as { __RIFF_TEST_MODE__?: boolean }).__RIFF_TEST_MODE__ === true;
  if (import.meta.env.DEV || testMode) {
    const handle = { api, useLibrary, usePlaylists, useSettings, useUi, usePlayer, useHeadphones, useEq, actions, commands, i18n, coverKeepStats, bootMs: 0 };
    Object.assign(window, { riff: handle, __riffTest: handle });
  }
  createRoot(document.getElementById('root')!).render(<App />);
  // Show the native window only after first paint (no white flash). No-op in browser.
  // Test instances stay hidden (the backend decides, no focus stealing) and record the time instead.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (testMode) (window as unknown as { __riffTest: { bootMs: number } }).__riffTest.bootMs = performance.now();
    // The backend shows the window — or keeps it in the tray when started with `--minimized` (autostart).
    else if (api.kind === 'tauri') void api.uiReady().catch(() => import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().show()));
  }));
}

/** Boot failed (e.g. a production bundle opened outside the app → no backend): say so instead of a blank window. */
function showFatal(err: unknown) {
  console.error(err);
  const root = document.getElementById('root');
  if (root && !root.hasChildNodes()) {
    root.style.cssText = 'padding:32px;font:14px/1.5 system-ui,sans-serif;color:#e8e8e8;white-space:pre-wrap';
    root.textContent = `${t('app.fatal')}\n${err instanceof Error ? err.message : String(err)}`;
  }
  if (api.kind === 'tauri') void import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().show()).catch(() => {});
}

/**
 * The backend may have failed to start (library.sqlite corrupt / locked / from a newer Riff): then nothing below
 * `boot()` can work. Show the blocking error screen first; it resolves once the backend is up (retry or a fresh
 * database) and the normal boot follows — no reload.
 */
async function start() {
  await initLanguageEarly(); // the language first: the startup-error screen is localized too
  const err = await api.getStartupError().catch(() => null);
  if (err) await (await import('./features/startup/StartupError')).showStartupError(err);
  await boot();
}

void start().catch(showFatal);
