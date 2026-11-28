/** Namespace `library` — see src/i18n/TRANSLATING.md. */
import { p } from '../../types';

export const library = {
  artists: 'Artists',
  allArtists: 'All artists',
  noArtist: 'No artist',
  pickArtist: 'Choose artist',
  title: 'Library',
  allAlbums: 'All albums',
  filterPlaceholder: 'Filter albums',
  clear: 'Clear',
  /** `albums` = «12 albums», `tracks` = «140 tracks» */
  meta: '{albums} · {tracks}',
  metaFiltered: '{n} of {total} · {albums} · {tracks}',
  notFound: 'Nothing found',
  notFoundText: 'No albums match “{text}”.',
  resetFilter: 'Clear filter',
  album: {
    back: 'Back (Backspace)',
    label: 'Album',
    labelYear: 'Album · {year}',
    toQueue: 'Add to queue',
    moreTitle: 'More: play next, add to playlist, album Auto-EQ…',
    more: 'More',
    gridLabel: 'Tracks of “{title}”',
    disc: 'Disc {n}',
  },
  empty: {
    scanning: 'Scanning library',
    phaseWalking: 'Finding files',
    phaseReading: 'Reading tags',
    phaseCovers: 'Covers',
    progress: '{phase} · {done}',
    progressOf: '{phase} · {done} of {total}',
    chooseTitle: 'Choose a music folder',
    chooseText: 'Riff will index it and watch for changes. Files on disk are never modified.',
    chooseButton: 'Choose folder',
    notFound: 'No music found',
    /** `n` is 1 for a single folder, 2 otherwise (grammar only); `list` = «“D:\Music”, “E:\Audio”». */
    notFoundText: p({
      one: 'There are no supported audio files in the folder {list}.',
      other: 'There are no supported audio files in the folders {list}.',
    }),
    quoted: '“{s}”',
    addFolder: 'Add folder',
    rescan: 'Rescan',
  },
  cmd: {
    focusFilter: 'Album filter',
    focusFilterKw: 'find search filter',
    back: 'Library: back',
    playAlbum: 'Play open album',
    enqueueAlbum: 'Add open album to queue',
  },
};
