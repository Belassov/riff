/** Commands owned by the stats feature: the «Статистика» page and the listening-history switches. */
import { registerCommands } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { clearHistory, openStats, setHistoryEnabled } from './actions';

registerCommands([
  { id: 'view.stats', title: 'Статистика прослушиваний', group: 'Навигация', keywords: 'история топ исполнители альбомы треки stats history часы', run: openStats },
  {
    id: 'history.toggle', title: 'История прослушиваний вкл/выкл', group: 'Библиотека', keywords: 'статистика вести историю scrobble',
    run: () => setHistoryEnabled(!useSettings.getState().historyEnabled),
  },
  { id: 'history.clear', title: 'Очистить историю прослушиваний…', group: 'Библиотека', keywords: 'статистика сброс удалить историю', run: clearHistory },
]);
