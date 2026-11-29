/** Shared words: counts, units, generic buttons, language names, command groups. */
import { p } from '../../types';

export const common = {
  count: {
    /** «5 треков» */
    tracks: p({ one: '{n} track', other: '{n} tracks' }),
    /** Genitive after «из / у всех / без»: «из 7 842 треков». English: same as `tracks`. */
    tracksGen: p({ one: '{n} track', other: '{n} tracks' }),
    albums: p({ one: '{n} album', other: '{n} albums' }),
    artists: p({ one: '{n} artist', other: '{n} artists' }),
    playlists: p({ one: '{n} playlist', other: '{n} playlists' }),
    files: p({ one: '{n} file', other: '{n} files' }),
    folders: p({ one: '{n} folder', other: '{n} folders' }),
  },
  /** Total durations: «41 мин», «4 ч 18 мин». */
  dur: {
    min: '{m} min',
    hmin: '{h} h {m} min',
  },
  /** Units: keep the language's convention (a space before the unit; «%» spacing). Values are formatted numbers. */
  unit: {
    db: '{v} dB',
    hz: '{v} Hz',
    khz: '{v} kHz',
    mhz: '{v} MHz',
    bit: '{v}-bit',
    kbps: '{v} kbps',
    sec: '{v} s',
    min: '{v} min',
    hours: '{v} h',
    percent: '{v}%',
    kb: '{v} KB',
    mb: '{v} MB',
  },
  ch: {
    mono: 'mono',
    stereo: 'stereo',
    n: '{n} ch',
  },
  tech: {
    unreadable: 'file cannot be read',
  },
  action: {
    ok: 'OK',
    cancel: 'Cancel',
    close: 'Close',
    save: 'Save',
    delete: 'Delete',
    remove: 'Remove',
    undo: 'Undo',
    retry: 'Retry',
    open: 'Open',
    settings: 'Settings',
    /** «Настроить» on a toast → the setting's home. */
    configure: 'Settings…',
    /** «Играть» — a track. */
    play: 'Play',
    /** «Слушать» — a container (playlist, album). */
    listen: 'Play',
    details: 'Details',
    back: 'Back',
    reset: 'Reset',
    rename: 'Rename',
  },
  state: {
    on: 'On',
    off: 'Off',
    loading: 'Loading…',
    none: 'None',
  },
  failure: {
    save: 'Could not save: {topic}',
    load: 'Could not load: {topic}',
    run: 'Could not start: {topic}',
  },
  key: {
    space: 'Space',
  },
  lang: {
    label: 'Language',
    system: 'System default',
    /** The picker's first option while following the system: «Как в системе (English)». */
    systemWith: 'System default ({name})',
    hint: 'The interface language. System default follows Windows',
    kw: 'language interface translation locale',
  },
  /** Command palette / hotkeys help sections (`Command.group`). */
  cmdGroup: {
    playback: 'Playback',
    navigation: 'Navigation',
    playlist: 'Playlist',
    view: 'View',
    sound: 'Sound',
    library: 'Library',
    app: 'App',
  },
  /** Names of the built-in auto playlists (store/playlists.ts `localizePlaylists`). */
  autoName: {
    all: 'All tracks',
    hires: 'Hi-Res 24/96',
    recent: 'Recently added',
    most: 'Most played',
    loved: 'Loved',
  },
  /** Playlist header line under an auto playlist's name. */
  autoKind: {
    all: 'Whole library',
    hires: 'Smart playlist · Hi-Res',
    recent: 'Smart playlist · 300 newest',
    mostPlayed: 'Smart playlist · statistics',
    loved: 'Smart playlist · ♥',
    forgotten: 'Smart playlist · not played for a while',
  },
  cmd: {
    language: 'Language…',
    languageKw: 'language interface translation locale english',
  },
};
