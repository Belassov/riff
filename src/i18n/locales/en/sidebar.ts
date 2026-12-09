/** Namespace `sidebar` — see src/i18n/TRANSLATING.md. */
export const sidebar = {
  title: 'Playlists',
  addTitle: 'New playlist (Ctrl N) or smart playlist',
  createMenu: 'Create',
  newPlaylist: 'Playlist',
  newSmart: 'Smart playlist…',
  importM3u: 'Import .m3u / .m3u8…',
  listAria: 'Playlists',
  empty: 'Playlists will appear once the library has music.',
  stats: 'Statistics',
  statsTitle: 'Listening statistics',
  /** `tracks` = «12 tracks» */
  metaSmart: '{tracks} · smart',
  menu: { dedupe: 'Remove duplicates', commitSort: 'Commit current sort', duplicate: 'Duplicate', freeze: 'Make a normal playlist', snapshot: 'Save as a normal playlist' },
  copyName: '{name} (copy)',
  /** `date` = «29 November 2026» */
  snapshotName: '{name} · {date}',
  /** `tracks` = «4 tracks» (genitive in Russian) */
  dropNew: 'New playlist from {tracks}',
  toast: {
    importEmpty: 'No tracks from the playlist files were found in the library',
    importedOne: 'Imported “{name}” · {tracks}',
    importedMany: 'Imported playlists: {n}',
    noDuplicates: 'No duplicates in this playlist',
    deduped: 'Removed {n} duplicate(s) from “{name}”',
    sortCommitted: 'Saved sorted order in “{name}”',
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
