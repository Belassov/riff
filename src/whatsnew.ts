/**
 * «Что нового» — release highlights shown once after an update (features/whatsnew) and from Настройки → О программе.
 *
 * Add a release: put a new entry FIRST. `version` is what settings.lastSeenVersion is compared with — the sheet
 * shows once per new top entry (never on a first run with an empty library). Keep items short: a title, one
 * sentence, and an optional «Открыть» deep link (`command` = a command id from the registry).
 *
 * Texts live in the dictionaries (namespace `whatsnew`), not here — this file only holds the structure:
 *   whatsnew.<entry.key>.date                    «28 ноября 2026» / «November 28, 2026» (plain text per locale)
 *   whatsnew.<entry.key>.items.<item.id>.title   short title
 *   whatsnew.<entry.key>.items.<item.id>.text    one sentence
 * `key` = 'v' + the version without dots (0.2.0 → 'v020'). A locale that lacks a release falls back to English.
 */
export interface WhatsNewItem {
  /** Dictionary key of the item (camelCase), also the React key. */
  id: string;
  /** Command id run by «Открыть» (must exist in the registry; unknown ids hide the button). */
  command?: string;
}

export interface WhatsNewEntry {
  /** Compared with settings.lastSeenVersion. */
  version: string;
  /** Dictionary key of the release: `whatsnew.<key>.…`. */
  key: string;
  items: WhatsNewItem[];
}

export const WHATS_NEW: WhatsNewEntry[] = [
  {
    version: '0.5.0',
    key: 'v050',
    items: [
      { id: 'browse', command: 'view.library' },
      { id: 'tableTools', command: 'view.layout' },
      { id: 'outputSwitch', command: 'view.settingsSound' },
      { id: 'palettePickers', command: 'view.palette' },
      { id: 'customEq', command: 'view.eq' },
      { id: 'queueMini', command: 'view.rightQueue' },
    ],
  },
  {
    version: '0.4.2',
    key: 'v042',
    items: [
      { id: 'safeVolume', command: 'view.settingsSound' },
      { id: 'queueSafe', command: 'view.rightQueue' },
      { id: 'palette', command: 'view.palette' },
      { id: 'honest', command: 'view.settings' },
    ],
  },
  {
    version: '0.4.1',
    key: 'v041',
    items: [
      { id: 'queueRoom', command: 'view.layout' },
      { id: 'miniStrip', command: 'view.layout' },
      { id: 'fsSpectrum', command: 'view.nowPlaying' },
      { id: 'cueNames', command: 'library.rescan' },
    ],
  },
  {
    version: '0.4.0',
    key: 'v040',
    items: [
      { id: 'love', command: 'view.hotkeys' },
      { id: 'queueKeys', command: 'view.rightQueue' },
      { id: 'artist', command: 'view.library' },
      { id: 'albums', command: 'view.layout' },
      { id: 'recent', command: 'playlist.recentlyPlayed' },
      { id: 'quiet', command: 'view.settingsSound' },
    ],
  },
  {
    version: '0.3.0',
    key: 'v030',
    items: [
      { id: 'languages', command: 'app.language' },
      { id: 'liveBg', command: 'view.nowPlaying' },
      { id: 'fsControls', command: 'view.nowPlaying' },
      { id: 'upNext', command: 'view.rightQueue' },
      { id: 'pulse', command: 'view.layout' },
    ],
  },
  {
    version: '0.2.0',
    key: 'v020',
    items: [
      { id: 'styles', command: 'view.layout' },
      { id: 'headphones', command: 'view.settingsHeadphones' },
      { id: 'autoEq', command: 'view.eq' },
      { id: 'radio', command: 'view.settingsSound' },
      { id: 'smart', command: 'playlist.newSmart' },
      { id: 'stats', command: 'view.stats' },
      { id: 'fullscreen', command: 'view.nowPlaying' },
      { id: 'mini', command: 'view.mini' },
      { id: 'live', command: 'view.layout' },
      { id: 'system', command: 'view.settingsSystem' },
      { id: 'sleep', command: 'view.settingsSound' },
      { id: 'library', command: 'view.settingsLibrary' },
    ],
  },
];

/** Version of the newest entry (what a dismissed sheet stores in settings.lastSeenVersion). */
export const WHATS_NEW_VERSION = WHATS_NEW[0].version;
