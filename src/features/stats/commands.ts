/** Commands owned by the stats feature: the «Статистика» page and the listening-history switches. */
import { t } from '@/i18n';
import { registerCommands } from '@/commands/registry';
import { useSettings } from '@/store/settings';
import { clearHistory, openStats, setHistoryEnabled } from './actions';

registerCommands([
  { id: 'view.stats', title: () => t('stats.cmd.open'), group: 'navigation', keys: ['Ctrl+4'], keywords: () => t('stats.cmd.openKw'), run: openStats },
  {
    id: 'history.toggle', title: () => t('stats.cmd.toggle'), group: 'library', keywords: () => t('stats.cmd.toggleKw'),
    run: () => setHistoryEnabled(!useSettings.getState().historyEnabled),
  },
  { id: 'history.clear', title: () => t('stats.cmd.clear'), group: 'library', keywords: () => t('stats.cmd.clearKw'), run: clearHistory },
]);
