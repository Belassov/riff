/** Core app commands (player, view, app). Feature-specific commands live in features/<x>/commands.ts. */
import { api } from '@/api';
import { t } from '@/i18n';
import * as A from '@/actions';
import { usePlayer } from '@/store/player';
import { redoPlaylistEdit, undoPlaylistEdit } from '@/store/playlists';
import { STYLES, type StyleName } from '@/lib/styles';
import { useSettings } from '@/store/settings';
import { closeOverlay, openOverlay, toast, useUi } from '@/store/ui';
import { registerCommands } from './registry';
import { getActiveList } from '@/features/playlist/trackList';
import { clearQueue } from '@/features/nowplaying/queueActions';
import { rescanLibrary } from '@/features/header/scanFeedback';
import { toggleMini } from '@/features/mini/window';
import { dismissWhatsNew, useWhatsNew } from '@/features/whatsnew/store';

const setStyle = (style: StyleName) => useSettings.getState().set({ style });
const noLayer = () => { const u = useUi.getState(); return !u.menu && !u.modal && !u.overlay; };

registerCommands([
  // ---- playback ----
  {
    // Nothing loaded yet → start the selected (or first) row of the open track list instead of doing nothing.
    id: 'player.togglePlay', title: () => t('app.cmd.togglePlay'), group: 'playback', keys: ['Space', 'MediaPlayPause'],
    run: () => {
      const L = getActiveList();
      if (usePlayer.getState().trackId == null && L?.hasRows()) { if (L.cursorIndex() < 0) L.selectIndex(0); L.playCursor(); return; }
      return A.togglePlay();
    },
  },
  { id: 'player.next', title: () => t('app.cmd.next'), group: 'playback', keys: ['Ctrl+ArrowRight', 'MediaTrackNext'], run: () => api.next() },
  { id: 'player.prev', title: () => t('app.cmd.prev'), group: 'playback', keys: ['Ctrl+ArrowLeft', 'MediaTrackPrevious'], run: () => api.prev() },
  { id: 'player.stop', title: () => t('app.cmd.stop'), group: 'playback', keys: ['MediaStop'], run: () => api.stop() },
  { id: 'player.seekFwd', title: () => t('app.cmd.seekFwd'), group: 'playback', keys: ['ArrowRight'], hidden: true, enabled: noLayer, run: () => A.seekBy(5) },
  { id: 'player.seekBack', title: () => t('app.cmd.seekBack'), group: 'playback', keys: ['ArrowLeft'], hidden: true, enabled: noLayer, run: () => A.seekBy(-5) },
  { id: 'player.seekFwdBig', title: () => t('app.cmd.seekFwdBig'), group: 'playback', keys: ['Shift+ArrowRight'], enabled: noLayer, run: () => A.seekBy(30) },
  { id: 'player.seekBackBig', title: () => t('app.cmd.seekBackBig'), group: 'playback', keys: ['Shift+ArrowLeft'], enabled: noLayer, run: () => A.seekBy(-30) },
  { id: 'player.volUp', title: () => t('app.cmd.volUp'), group: 'sound', keys: ['Ctrl+ArrowUp'], run: () => A.volumeBy(0.05) },
  { id: 'player.volDown', title: () => t('app.cmd.volDown'), group: 'sound', keys: ['Ctrl+ArrowDown'], run: () => A.volumeBy(-0.05) },
  { id: 'player.mute', title: () => t('app.cmd.mute'), group: 'sound', keys: ['M'], enabled: noLayer, run: () => api.setMuted(!usePlayer.getState().muted) },
  { id: 'player.shuffle', title: () => t('app.cmd.shuffle'), group: 'playback', keys: ['S'], enabled: noLayer, run: () => api.setShuffle(!usePlayer.getState().shuffle) },
  { id: 'player.repeat', title: () => t('app.cmd.repeat'), group: 'playback', keys: ['R'], enabled: noLayer, run: A.cycleRepeat },
  {
    id: 'player.stopAfter', title: () => t('app.cmd.stopAfter'), group: 'playback', keys: ['Ctrl+Shift+S'],
    run: async () => { const on = !usePlayer.getState().stopAfterCurrent; await api.setStopAfterCurrent(on); toast(on ? t('app.toast.stopAfterOn') : t('app.toast.stopAfterOff')); },
  },
  { id: 'player.clearQueue', title: () => t('app.cmd.clearQueue'), group: 'playback', keywords: () => t('app.cmd.clearQueueKw'), run: () => clearQueue() },
  { id: 'nav.goToPlaying', title: () => t('app.cmd.goToPlaying'), group: 'navigation', keys: ['Ctrl+J'], keywords: () => t('app.cmd.goToPlayingKw'), run: A.goToPlaying },

  // ---- navigation / view ----
  { id: 'view.palette', title: () => t('app.cmd.palette'), group: 'navigation', keys: ['Ctrl+K', 'Ctrl+P'], global: true, hidden: true, run: () => (useUi.getState().overlay === 'palette' ? closeOverlay() : openOverlay('palette')) },
  { id: 'view.playlists', title: () => t('app.cmd.playlists'), group: 'navigation', keys: ['Ctrl+1'], run: () => useSettings.getState().set({ view: 'playlist' }) },
  { id: 'view.library', title: () => t('app.cmd.library'), group: 'navigation', keys: ['Ctrl+2'], run: () => {
      // First press only switches the view (the open artist / album is where you left it); pressing it again while
      // already in the library goes to «Все альбомы».
      if (useSettings.getState().view === 'library') useUi.setState({ library: { artist: null, albumId: null } });
      else useSettings.getState().set({ view: 'library' });
    } },
  { id: 'view.eq', title: () => t('app.cmd.eq'), group: 'sound', keys: ['Ctrl+E'], keywords: () => t('app.cmd.eqKw'), run: () => openOverlay('eq') },
  { id: 'view.layout', title: () => t('app.cmd.layout'), group: 'view', keys: ['Ctrl+Shift+L'], keywords: () => t('app.cmd.layoutKw'), run: () => openOverlay('layout') },
  { id: 'view.settings', title: () => t('app.cmd.settings'), group: 'app', keys: ['Ctrl+,'], keywords: () => t('app.cmd.settingsKw'), run: () => openOverlay('settings') },
  { id: 'view.hotkeys', title: () => t('app.cmd.hotkeys'), group: 'app', keys: ['F1', 'Shift+?'], keywords: () => t('app.cmd.hotkeysKw'), run: () => openOverlay('hotkeys') },
  { id: 'view.mini', title: () => t('app.cmd.mini'), group: 'view', keys: ['Ctrl+M'], run: toggleMini },
  { id: 'view.toggleMode', title: () => t('app.cmd.toggleMode'), group: 'view', keys: ['Ctrl+Shift+T'], run: () => useSettings.getState().set({ mode: useSettings.getState().mode === 'dark' ? 'light' : 'dark' }) },
  // «Стиль: <Name>» for every registered theme (ids stay view.styleKinetic / view.styleRiso … for saved hotkeys).
  ...STYLES.map((st) => ({
    id: `view.style${st.name}`, title: () => t('app.cmd.style', { name: st.name }), group: 'view' as const, noHotkeys: true, paletteSub: true, keywords: () => t('app.cmd.styleKw', { desc: st.description }), run: () => setStyle(st.id),
  })),
  { id: 'view.density', title: () => t('app.cmd.density'), group: 'view', run: () => useSettings.getState().set({ density: useSettings.getState().density === 'compact' ? 'medium' : 'compact' }) },
  { id: 'view.toggleSidebar', title: () => t('overlays.layout.panelSidebar'), group: 'view', keywords: () => t('settings.elsewhere.panels.kw'), run: () => { const s = useSettings.getState(); s.set({ panels: { ...s.panels, sidebar: !s.panels.sidebar } }); } },
  { id: 'view.toggleRight', title: () => t('overlays.layout.panelRight'), group: 'view', keywords: () => t('settings.elsewhere.panels.kw'), run: () => { const s = useSettings.getState(); s.set({ panels: { ...s.panels, right: !s.panels.right } }); } },
  { id: 'view.toggleViz', title: () => t('overlays.layout.panelViz'), group: 'view', keywords: () => t('settings.elsewhere.panels.kw'), run: () => { const s = useSettings.getState(); s.set({ panels: { ...s.panels, viz: !s.panels.viz } }); } },
  {
    id: 'app.escape', title: () => t('app.cmd.escape'), group: 'app', keys: ['Escape'], global: true, hidden: true, noHotkeys: true,
    run: () => {
      const u = useUi.getState();
      if (u.menu) useUi.setState({ menu: null });
      else if (u.modal) { u.modal.resolve(null); useUi.setState({ modal: null }); }
      else if (u.overlay) closeOverlay();
      else if (useWhatsNew.getState().open) dismissWhatsNew(); // the corner card is not modal, but Esc still puts it away
      else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
  },

  // ---- playlists ----
  { id: 'playlist.new', title: () => t('app.cmd.newPlaylist'), group: 'playlist', keys: ['Ctrl+N'], run: () => A.createPlaylist() },
  { id: 'playlist.undo', title: () => t('app.cmd.undoPlaylist'), group: 'playlist', keys: ['Ctrl+Z'], run: async () => { const l = await undoPlaylistEdit(); toast(l ? t('app.toast.undone', { label: l }) : t('app.toast.nothingToUndo')); } },
  { id: 'playlist.redo', title: () => t('app.cmd.redoPlaylist'), group: 'playlist', keys: ['Ctrl+Y', 'Ctrl+Shift+Z'], run: async () => { const l = await redoPlaylistEdit(); if (l) toast(t('app.toast.redone', { label: l })); } },

  // ---- library ----
  { id: 'library.rescan', title: () => t('app.cmd.rescan'), group: 'library', keys: ['F5'], enabled: noLayer, keywords: () => t('app.cmd.rescanKw'), run: () => rescanLibrary(false) },
  { id: 'library.rescanFull', title: () => t('app.cmd.rescanFull'), group: 'library', run: () => rescanLibrary(true) },
]);
