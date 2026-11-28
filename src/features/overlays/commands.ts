/** Commands owned by the overlays feature (settings entry points). Palette/EQ/layout/hotkeys open via core.ts. */
import { registerCommands } from '@/commands/registry';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { openAlbumEq, toast } from '@/store/ui';
import { addLibraryFolder } from '@/actions';
import { openSettings } from './settingsNav';
import { setZoom, stepZoom, zoomAvailable, zoomLabel } from '@/lib/zoom';

/** Ctrl+= / Ctrl+− / Ctrl+0: «Масштаб интерфейса» (lib/zoom.ts). In a plain browser the keys stay with the browser's own zoom. */
function zoomBy(dir: 1 | -1 | 0) {
  const next = dir === 0 ? 1 : stepZoom(useSettings.getState().uiZoom, dir);
  setZoom(next);
  toast(`Масштаб интерфейса: ${zoomLabel(next)}`);
}

registerCommands([
  { id: 'view.zoomIn', title: 'Масштаб интерфейса: крупнее', group: 'Вид', keys: ['Ctrl+=', 'Ctrl+Shift+='], global: true, keywords: 'zoom увеличить размер', enabled: zoomAvailable, run: () => zoomBy(1) },
  { id: 'view.zoomOut', title: 'Масштаб интерфейса: мельче', group: 'Вид', keys: ['Ctrl+-'], global: true, keywords: 'zoom уменьшить размер', enabled: zoomAvailable, run: () => zoomBy(-1) },
  { id: 'view.zoomReset', title: 'Масштаб интерфейса: 100 %', group: 'Вид', keys: ['Ctrl+0'], global: true, keywords: 'zoom сброс размер', enabled: zoomAvailable, run: () => zoomBy(0) },
  { id: 'library.addFolder', title: 'Добавить папку в библиотеку…', group: 'Библиотека', keywords: 'папка folder root импорт', run: addLibraryFolder },
  { id: 'view.settingsLibrary', title: 'Настройки: библиотека (папки, анализ, инструменты)', group: 'Библиотека', keywords: 'настройки сканирование состав форматы история дубликаты', run: () => openSettings('library') },
  { id: 'view.settingsSound', title: 'Настройки: звук (устройство, ReplayGain, переходы)', group: 'Звук', keywords: 'wasapi exclusive эксклюзивный bit-perfect цап dac replaygain gapless кроссфейд перемешивание таймер сна', run: () => openSettings('sound') },
  {
    id: 'eq.albumAutoEq', title: 'Авто-EQ текущего альбома…', group: 'Звук', keywords: 'auto eq тональный баланс коррекция альбом спектр',
    run: () => { const id = usePlayer.getState().trackId; const t = id != null ? getTrack(id) : undefined; if (t && t.albumId > 0) openAlbumEq(t.albumId); else toast('Сейчас ничего не играет из библиотеки'); },
  },
  {
    id: 'eq.autoEqAlbums', title: 'Авто-EQ по альбомам вкл/выкл', group: 'Звук', keywords: 'auto eq тональный баланс коррекция альбом',
    run: () => { const s = useSettings.getState(); const on = s.autoEqMode !== 'album'; s.set({ autoEqMode: on ? 'album' : 'off' }); toast(on ? 'Авто-EQ: по альбомам' : 'Авто-EQ выключен'); },
  },
  { id: 'view.settingsHotkeys', title: 'Настройки: горячие клавиши', group: 'Приложение', keywords: 'hotkeys клавиши сочетания переназначить', run: () => openSettings('hotkeys') },
]);
