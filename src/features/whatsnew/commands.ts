/** Commands: «Что нового». */
import { registerCommands } from '@/commands/registry';
import { t } from '@/i18n';
import { showWhatsNew } from './store';

registerCommands([
  { id: 'app.whatsNew', title: () => t('whatsnew.cmd.open'), group: 'app', keywords: () => t('whatsnew.cmd.openKw'), run: showWhatsNew },
]);
