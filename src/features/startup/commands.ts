/** Commands: recovery. */
import { registerCommands } from '@/commands/registry';
import { t } from '@/i18n';
import { restartEngine, useEngine } from './engine';

registerCommands([
  { id: 'audio.restartEngine', title: () => t('startup.cmd.restartEngine'), group: 'sound', keywords: () => t('startup.cmd.restartEngineKw'), enabled: () => !useEngine.getState().alive, run: restartEngine },
]);
