/** Namespace `header` — see src/i18n/TRANSLATING.md. */
import { p } from '../../types';

export const header = {
  tabs: {
    label: 'Sections',
    playlists: 'Playlists',
    playlistsTip: 'Playlists (Ctrl 1)',
    library: 'Library',
    libraryTip: 'Library (Ctrl 2) · again — all albums',
  },
  search: {
    tip: 'Search tracks, albums, commands (Ctrl K)',
    short: 'Search',
    full: 'Search tracks, albums, commands',
  },
  btn: {
    eq: 'Equalizer (Ctrl E)',
    layout: 'Appearance: style, theme, panels (Ctrl Shift L)',
    mini: 'Mini player (Ctrl M)',
    settings: 'Settings (Ctrl ,)',
  },
  scan: {
    walking: 'Finding files',
    reading: 'Reading tags',
    covers: 'Covers',
  },
  toast: {
    ready: p({ one: 'Library ready: {n} track', other: 'Library ready: {n} tracks' }),
    grew: p({ one: 'Library updated: +{n} track · {total} in total', other: 'Library updated: +{n} tracks · {total} in total' }),
    shrank: p({ one: 'Library updated: −{n} track · {total} in total', other: 'Library updated: −{n} tracks · {total} in total' }),
    folderEmpty: 'No music found in this folder',
    unchanged: 'Library is up to date — no changes',
    headphones: 'Listening on headphones? Riff can even out their sound',
  },
};
