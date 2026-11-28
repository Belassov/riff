import { p, type PartialMessages } from '../../types';
import type { header as En } from '../en/header';

export const header: PartialMessages<typeof En> = {
  tabs: {
    label: 'Розділи',
    playlists: 'Плейлисти',
    playlistsTip: 'Плейлисти (Ctrl 1)',
    library: 'Бібліотека',
    libraryTip: 'Бібліотека (Ctrl 2) · ще раз — усі альбоми',
  },
  search: {
    tip: 'Пошук треків, альбомів, команд (Ctrl K)',
    short: 'Пошук',
    full: 'Пошук треків, альбомів, команд',
  },
  btn: {
    eq: 'Еквалайзер (Ctrl E)',
    layout: 'Оформлення: стиль, тема, панелі (Ctrl Shift L)',
    mini: 'Міні-плеєр (Ctrl M)',
    settings: 'Налаштування (Ctrl ,)',
  },
  scan: {
    walking: 'Пошук файлів',
    reading: 'Читання тегів',
    covers: 'Обкладинки',
  },
  toast: {
    ready: p({ one: 'Бібліотека готова: {n} трек', few: 'Бібліотека готова: {n} треки', many: 'Бібліотека готова: {n} треків', other: 'Бібліотека готова: {n} треку' }),
    grew: p({ one: 'Бібліотеку оновлено: +{n} трек · усього {total}', few: 'Бібліотеку оновлено: +{n} треки · усього {total}', many: 'Бібліотеку оновлено: +{n} треків · усього {total}', other: 'Бібліотеку оновлено: +{n} треку · усього {total}' }),
    shrank: p({ one: 'Бібліотеку оновлено: −{n} трек · усього {total}', few: 'Бібліотеку оновлено: −{n} треки · усього {total}', many: 'Бібліотеку оновлено: −{n} треків · усього {total}', other: 'Бібліотеку оновлено: −{n} треку · усього {total}' }),
    folderEmpty: 'У цій теці музики не знайдено',
    unchanged: 'Бібліотека актуальна — змін немає',
    headphones: 'Слухаєте у навушниках? Riff може вирівняти їхній звук',
  },
};
