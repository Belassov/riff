/** Commands: «Что нового». */
import { registerCommands } from '@/commands/registry';
import { showWhatsNew } from './store';

registerCommands([
  { id: 'app.whatsNew', title: 'Что нового в Riff', group: 'Приложение', keywords: 'обновление изменения changelog новости версия', run: showWhatsNew },
]);
