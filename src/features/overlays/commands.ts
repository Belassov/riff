/** Commands owned by the overlays feature (settings entry points). Palette/EQ/layout/hotkeys open via core.ts. */
import { registerCommands } from '@/commands/registry';
import { getTrack } from '@/store/library';
import { usePlayer } from '@/store/player';
import { useSettings } from '@/store/settings';
import { openAlbumEq, toast } from '@/store/ui';
import { addLibraryFolder, openSettings } from './SettingsModal';

registerCommands([
  { id: 'library.addFolder', title: 'Добавить папку в библиотеку…', group: 'Библиотека', keywords: 'папка folder root импорт', run: addLibraryFolder },
  { id: 'view.settingsLibrary', title: 'Папки библиотеки и статистика', group: 'Библиотека', keywords: 'настройки сканирование статистика форматы', run: () => openSettings('library') },
  { id: 'view.settingsSound', title: 'Устройство вывода и режим (WASAPI)', group: 'Звук', keywords: 'exclusive эксклюзивный bit-perfect цап dac replaygain gapless кроссфейд', run: () => openSettings('sound') },
  {
    id: 'eq.albumAutoEq', title: 'Авто-EQ текущего альбома…', group: 'Звук', keywords: 'auto eq тональный баланс коррекция альбом спектр',
    run: () => { const id = usePlayer.getState().trackId; const t = id != null ? getTrack(id) : undefined; if (t && t.albumId > 0) openAlbumEq(t.albumId); else toast('Сейчас ничего не играет из библиотеки'); },
  },
  {
    id: 'eq.autoEqAlbums', title: 'Auto-EQ по альбомам вкл/выкл', group: 'Звук', keywords: 'auto eq тональный баланс коррекция альбом',
    run: () => { const s = useSettings.getState(); const on = s.autoEqMode !== 'album'; s.set({ autoEqMode: on ? 'album' : 'off' }); toast(on ? 'Auto-EQ по альбомам включён' : 'Auto-EQ выключен'); },
  },
  { id: 'view.settingsHotkeys', title: 'Переназначить горячие клавиши', group: 'Приложение', keywords: 'hotkeys клавиши сочетания', run: () => openSettings('hotkeys') },
]);
