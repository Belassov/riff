/** Commands: recovery. */
import { registerCommands } from '@/commands/registry';
import { restartEngine, useEngine } from './engine';

registerCommands([
  { id: 'audio.restartEngine', title: 'Перезапустить аудиодвижок', group: 'Звук', keywords: 'звук пропал не играет движок engine restart перезапуск', enabled: () => !useEngine.getState().alive, run: restartEngine },
]);
