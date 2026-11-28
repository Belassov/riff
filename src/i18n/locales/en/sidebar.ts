/** Namespace `sidebar` — see src/i18n/TRANSLATING.md. */
export const sidebar = {
  title: 'Playlists',
  addTitle: 'New playlist (Ctrl N) or smart playlist',
  createMenu: 'Create',
  newPlaylist: 'Playlist',
  newSmart: 'Smart playlist…',
  listAria: 'Playlists',
  empty: 'Playlists will appear once the library has music.',
  stats: 'Statistics',
  statsTitle: 'Listening statistics',
  /** `tracks` = «12 tracks» */
  metaSmart: '{tracks} · smart',
  menu: { duplicate: 'Duplicate', freeze: 'Make a normal playlist', snapshot: 'Save as a normal playlist' },
  copyName: '{name} (copy)',
  /** `date` = «29 November 2026» */
  snapshotName: '{name} · {date}',
  /** `tracks` = «4 tracks» (genitive in Russian) */
  dropNew: 'New playlist from {tracks}',
  toast: {
    duplicated: 'Copy created: “{name}”',
    frozen: '“{name}” is now a normal playlist · {tracks}',
    unfrozen: 'Rules of “{name}” are back',
    snapshot: 'Saved “{name}” · {tracks}',
    failed: 'Could not do it: {err}',
  },
  cmd: {
    moveUp: 'Move playlist up in the list',
    moveDown: 'Move playlist down in the list',
    rename: 'Rename playlist',
    delete: 'Delete playlist',
    deleteKey: 'Delete playlist (in the playlist list)',
    next: 'Next playlist',
    prev: 'Previous playlist',
    toTable: 'Go to track list',
  },
};
