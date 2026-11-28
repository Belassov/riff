import type { PartialMessages } from '../../types';
import type { sidebar as En } from '../en/sidebar';

export const sidebar: PartialMessages<typeof En> = {
  title: 'Плейлисти',
  addTitle: 'Новий плейлист (Ctrl N) або розумний плейлист',
  createMenu: 'Створити',
  newPlaylist: 'Плейлист',
  newSmart: 'Розумний плейлист…',
  listAria: 'Плейлисти',
  empty: 'Плейлисти з’являться, щойно в бібліотеці буде музика.',
  stats: 'Статистика',
  statsTitle: 'Статистика прослуховувань',
  metaSmart: '{tracks} · розумний',
  menu: { duplicate: 'Дублювати', freeze: 'Зробити звичайним плейлистом', snapshot: 'Зберегти як звичайний плейлист' },
  copyName: '{name} (копія)',
  snapshotName: '{name} · {date}',
  dropNew: 'Новий плейлист із {tracks}',
  toast: {
    duplicated: 'Створено копію «{name}»',
    frozen: '«{name}» тепер звичайний плейлист · {tracks}',
    unfrozen: 'Правила «{name}» повернулися',
    snapshot: 'Збережено «{name}» · {tracks}',
    failed: 'Не вдалося: {err}',
  },
  cmd: {
    moveUp: 'Підняти плейлист у списку',
    moveDown: 'Опустити плейлист у списку',
    rename: 'Перейменувати плейлист',
    delete: 'Видалити плейлист',
    deleteKey: 'Видалити плейлист (у списку плейлистів)',
    next: 'Наступний плейлист',
    prev: 'Попередній плейлист',
    toTable: 'Перейти до списку треків',
  },
};
