/** Core app commands (player, view, app). Feature-specific commands live in features/<x>/commands.ts. */
import { api } from '@/api';
import * as A from '@/actions';
import { usePlayer } from '@/store/player';
import { redoPlaylistEdit, undoPlaylistEdit } from '@/store/playlists';
import { STYLES, type StyleName } from '@/lib/styles';
import { useSettings } from '@/store/settings';
import { closeOverlay, openOverlay, toast, useUi } from '@/store/ui';
import { registerCommands } from './registry';
import { getActiveList } from '@/features/playlist/trackList';
import { clearQueue } from '@/features/nowplaying/queueActions';
import { expectScanFeedback } from '@/features/header/scanFeedback';
import { dismissWhatsNew, useWhatsNew } from '@/features/whatsnew/store';

const setStyle = (style: StyleName) => useSettings.getState().set({ style });

registerCommands([
  // ---- playback ----
  {
    // Nothing loaded yet → start the selected (or first) row of the open track list instead of doing nothing.
    id: 'player.togglePlay', title: 'Воспроизведение / пауза', group: 'Воспроизведение', keys: ['Space', 'MediaPlayPause'],
    run: () => {
      const L = getActiveList();
      if (usePlayer.getState().trackId == null && L?.hasRows()) { if (L.cursorIndex() < 0) L.selectIndex(0); L.playCursor(); return; }
      return A.togglePlay();
    },
  },
  { id: 'player.next', title: 'Следующий трек', group: 'Воспроизведение', keys: ['Ctrl+ArrowRight', 'MediaTrackNext'], run: () => api.next() },
  { id: 'player.prev', title: 'Предыдущий трек', group: 'Воспроизведение', keys: ['Ctrl+ArrowLeft', 'MediaTrackPrevious'], run: () => api.prev() },
  { id: 'player.stop', title: 'Стоп', group: 'Воспроизведение', keys: ['MediaStop'], run: () => api.stop() },
  { id: 'player.seekFwd', title: 'Вперёд на 5 с', group: 'Воспроизведение', keys: ['ArrowRight'], hidden: true, run: () => A.seekBy(5) },
  { id: 'player.seekBack', title: 'Назад на 5 с', group: 'Воспроизведение', keys: ['ArrowLeft'], hidden: true, run: () => A.seekBy(-5) },
  { id: 'player.seekFwdBig', title: 'Вперёд на 30 с', group: 'Воспроизведение', keys: ['Shift+ArrowRight'], run: () => A.seekBy(30) },
  { id: 'player.seekBackBig', title: 'Назад на 30 с', group: 'Воспроизведение', keys: ['Shift+ArrowLeft'], run: () => A.seekBy(-30) },
  { id: 'player.volUp', title: 'Громче', group: 'Звук', keys: ['Ctrl+ArrowUp'], run: () => A.volumeBy(0.05) },
  { id: 'player.volDown', title: 'Тише', group: 'Звук', keys: ['Ctrl+ArrowDown'], run: () => A.volumeBy(-0.05) },
  { id: 'player.mute', title: 'Без звука', group: 'Звук', keys: ['M'], run: () => api.setMuted(!usePlayer.getState().muted) },
  { id: 'player.shuffle', title: 'Перемешивание вкл/выкл', group: 'Воспроизведение', keys: ['S'], run: () => api.setShuffle(!usePlayer.getState().shuffle) },
  { id: 'player.repeat', title: 'Повтор: выкл → плейлист → трек', group: 'Воспроизведение', keys: ['R'], run: A.cycleRepeat },
  {
    id: 'player.stopAfter', title: 'Стоп после текущего', group: 'Воспроизведение', keys: ['Ctrl+Shift+S'],
    run: async () => { const on = !usePlayer.getState().stopAfterCurrent; await api.setStopAfterCurrent(on); toast(on ? 'Остановлюсь после этого трека' : 'Стоп после текущего — выкл'); },
  },
  { id: 'player.clearQueue', title: 'Очистить очередь', group: 'Воспроизведение', keywords: 'queue', run: () => clearQueue() },
  { id: 'nav.goToPlaying', title: 'Перейти к играющему', group: 'Навигация', keys: ['Ctrl+J'], keywords: 'сейчас играет now playing', run: A.goToPlaying },

  // ---- navigation / view ----
  { id: 'view.palette', title: 'Поиск и команды', group: 'Навигация', keys: ['Ctrl+K', 'Ctrl+P'], global: true, hidden: true, run: () => (useUi.getState().overlay === 'palette' ? closeOverlay() : openOverlay('palette')) },
  { id: 'view.playlists', title: 'Плейлисты', group: 'Навигация', keys: ['Ctrl+1'], run: () => useSettings.getState().set({ view: 'playlist' }) },
  { id: 'view.library', title: 'Библиотека', group: 'Навигация', keys: ['Ctrl+2'], run: () => {
      // First press only switches the view (the open artist / album is where you left it); pressing it again while
      // already in the library goes to «Все альбомы».
      if (useSettings.getState().view === 'library') useUi.setState({ library: { artist: null, albumId: null } });
      else useSettings.getState().set({ view: 'library' });
    } },
  { id: 'view.eq', title: 'Эквалайзер и Авто-EQ', group: 'Звук', keys: ['Ctrl+E'], keywords: 'eq equalizer пресеты auto', run: () => openOverlay('eq') },
  { id: 'view.layout', title: 'Оформление: стиль, тема, панели, колонки', group: 'Вид', keys: ['Ctrl+Shift+L'], keywords: 'раскладка layout вид внешний темы плотность масштаб анимации', run: () => openOverlay('layout') },
  { id: 'view.settings', title: 'Настройки', group: 'Приложение', keys: ['Ctrl+,'], keywords: 'settings параметры звук библиотека система wasapi exclusive устройство цап replaygain папка', run: () => openOverlay('settings') },
  { id: 'view.hotkeys', title: 'Шпаргалка горячих клавиш', group: 'Приложение', keys: ['F1', 'Shift+?'], keywords: 'горячие клавиши hotkeys help справка сочетания', run: () => openOverlay('hotkeys') },
  { id: 'view.mini', title: 'Мини-плеер', group: 'Вид', keys: ['Ctrl+M'], run: () => { const on = !useUi.getState().mini; useUi.setState({ mini: on }); void api.setMiniMode(on); } },
  { id: 'view.toggleMode', title: 'Светлая / тёмная тема', group: 'Вид', keys: ['Ctrl+Shift+T'], run: () => useSettings.getState().set({ mode: useSettings.getState().mode === 'dark' ? 'light' : 'dark' }) },
  // «Стиль: <Name>» for every registered theme (ids stay view.styleKinetic / view.styleRiso … for saved hotkeys).
  ...STYLES.map((st) => ({
    id: `view.style${st.name}`, title: `Стиль: ${st.name}`, group: 'Вид' as const, keywords: `тема оформление ${st.description}`, run: () => setStyle(st.id),
  })),
  { id: 'view.density', title: 'Плотность: компактно / средне', group: 'Вид', run: () => useSettings.getState().set({ density: useSettings.getState().density === 'compact' ? 'medium' : 'compact' }) },
  {
    id: 'app.escape', title: 'Закрыть верхний слой', group: 'Приложение', keys: ['Escape'], global: true, hidden: true,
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
  { id: 'playlist.new', title: 'Новый плейлист', group: 'Плейлист', keys: ['Ctrl+N'], run: () => A.createPlaylist() },
  { id: 'playlist.undo', title: 'Отменить правку плейлиста', group: 'Плейлист', keys: ['Ctrl+Z'], run: async () => { const l = await undoPlaylistEdit(); toast(l ? `Отменено: ${l}` : 'Нечего отменять'); } },
  { id: 'playlist.redo', title: 'Повторить правку плейлиста', group: 'Плейлист', keys: ['Ctrl+Y', 'Ctrl+Shift+Z'], run: async () => { const l = await redoPlaylistEdit(); if (l) toast(`Повторено: ${l}`); } },

  // ---- library ----
  { id: 'library.rescan', title: 'Обновить библиотеку', group: 'Библиотека', keys: ['F5'], keywords: 'скан rescan', run: () => { expectScanFeedback(); return api.rescan(false); } },
  { id: 'library.rescanFull', title: 'Пересканировать библиотеку полностью', group: 'Библиотека', run: () => { expectScanFeedback(); return api.rescan(true); } },
]);
