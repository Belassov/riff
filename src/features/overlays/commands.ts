/** Commands owned by the overlays feature (settings entry points). Palette/EQ/layout/hotkeys open via core.ts. */
import { registerCommands } from '@/commands/registry';
import { addLibraryFolder, openSettings } from './SettingsModal';

registerCommands([
  { id: 'library.addFolder', title: 'Добавить папку в библиотеку…', group: 'Библиотека', keywords: 'папка folder root импорт', run: addLibraryFolder },
  { id: 'view.settingsLibrary', title: 'Папки библиотеки и статистика', group: 'Библиотека', keywords: 'настройки сканирование статистика форматы', run: () => openSettings('library') },
  { id: 'view.settingsSound', title: 'Устройство вывода и режим (WASAPI)', group: 'Звук', keywords: 'exclusive эксклюзивный bit-perfect цап dac replaygain gapless кроссфейд', run: () => openSettings('sound') },
  { id: 'view.settingsHotkeys', title: 'Переназначить горячие клавиши', group: 'Приложение', keywords: 'hotkeys клавиши сочетания', run: () => openSettings('hotkeys') },
]);
