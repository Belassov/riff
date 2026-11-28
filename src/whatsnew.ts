/**
 * «Что нового» — release highlights shown once after an update (features/whatsnew) and from Настройки → О программе.
 *
 * Add a release: put a new entry FIRST. `version` is what settings.lastSeenVersion is compared with — the sheet
 * shows once per new top entry (never on a first run with an empty library). Keep items short: a title, one
 * sentence, and an optional «Открыть» deep link (`command` = a command id from the registry).
 */
export interface WhatsNewItem {
  title: string;
  text: string;
  /** Command id run by «Открыть» (must exist in the registry; unknown ids hide the button). */
  command?: string;
}

export interface WhatsNewEntry {
  /** Compared with settings.lastSeenVersion. */
  version: string;
  /** Human date for the header. */
  date: string;
  items: WhatsNewItem[];
}

export const WHATS_NEW: WhatsNewEntry[] = [
  {
    version: '0.2.0',
    date: '28 ноября 2026',
    items: [
      { title: 'Пять новых тем', text: 'Swiss, Phantom, Vinyl, Midnight и Mono — каждая в тёмном и светлом варианте.', command: 'view.layout' },
      { title: 'Коррекция наушников', text: 'Профили из базы AutoEQ под вашу модель, DT 770 PRO встроен. Сравнение A/B — Ctrl B.', command: 'view.settingsHeadphones' },
      { title: 'Авто-EQ по альбомам', text: 'Плеер выравнивает тональный баланс каждого альбома; силу и исключения можно настроить.', command: 'view.eq' },
      { title: 'Сейчас играет — на весь экран', text: 'Большая обложка, спектр и дорожка. F11 или двойной клик по обложке.', command: 'view.nowPlaying' },
      { title: 'Дорожка пульсирует в такт', text: 'Дорожка перемотки светится и «дышит» с музыкой: выкл / мягко / ярко в «Оформлении».', command: 'view.layout' },
      { title: 'Новый мини-плеер', text: 'Обложка, спектр, дорожка и «Далее» в окне поверх остальных.', command: 'view.mini' },
      { title: 'Быстрые анимации', text: 'Переходы стали плавными и не задерживают ввод. Отключаются в «Оформлении».', command: 'view.layout' },
      { title: 'Таймер сна', text: 'Плавно затухает и ставит на паузу: Настройки → Звук, или правый клик по времени.', command: 'view.settingsSound' },
      { title: 'Анализ громкости', text: 'ReplayGain считается для всей библиотеки — без скачков громкости между альбомами.', command: 'view.settingsLibrary' },
    ],
  },
];

/** Version of the newest entry (what a dismissed sheet stores in settings.lastSeenVersion). */
export const WHATS_NEW_VERSION = WHATS_NEW[0].version;
