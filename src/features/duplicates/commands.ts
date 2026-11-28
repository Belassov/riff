/** Commands owned by the library tools (duplicate finder, missing files). */
import { t } from '@/i18n';
import { registerCommands } from '@/commands/registry';
import { openDuplicates, openMissingFiles } from './actions';

registerCommands([
  { id: 'library.duplicates', title: () => t('dupes.cmd.find'), group: 'library', keywords: () => t('dupes.cmd.findKw'), run: openDuplicates },
  { id: 'library.missing', title: () => t('dupes.cmd.missing'), group: 'library', keywords: () => t('dupes.cmd.missingKw'), run: openMissingFiles },
]);
