/** Commands owned by the library tools (duplicate finder, missing files). */
import { registerCommands } from '@/commands/registry';
import { openDuplicates, openMissingFiles } from './actions';

registerCommands([
  { id: 'library.duplicates', title: 'Найти дубликаты', group: 'Библиотека', keywords: 'дубли одинаковые копии повторы duplicates качество', run: openDuplicates },
  { id: 'library.missing', title: 'Потерянные файлы', group: 'Библиотека', keywords: 'не найдено missing удалённые отсутствующие убрать из библиотеки', run: openMissingFiles },
]);
