/** Namespace `listening` — see src/i18n/TRANSLATING.md. */
import { p } from '../../types';

export const listening = {
  shuffle: {
    random: 'Random',
    smart: 'Smart',
    albums: 'By album',
    hintRandom: 'Any order.',
    hintSmart: 'The same artist never plays twice in a row; tracks you have not heard for a while come a little earlier.',
    hintAlbums: 'Albums in random order, tracks inside them in order.',
  },
  crossfeed: {
    off: 'Off',
    light: 'Light',
    medium: 'Medium',
    strong: 'Strong',
  },
  radio: {
    sourceName: 'Radio: {title}',
    toPlaylist: 'To playlist',
  },
  queue: {
    dialogTitle: 'Queue → playlist',
    defaultName: 'Queue · {date}',
    save: 'Save',
    newPlaylist: 'New playlist…',
  },
  toast: {
    radioNeedsLibrary: 'Radio works with library tracks only',
    radioFailed: 'Could not build the radio: {err}',
    radioNoSimilar: 'No similar tracks found — is the library still being analyzed?',
    radioStarted: 'Radio: {artist} — {title} · {tracks}',
    queueEmpty: 'The queue is empty',
    playlistCreated: 'Playlist “{name}” created: {tracks}',
    nothingPlaying: 'Nothing is playing',
    shuffle: 'Shuffle: {mode}',
    autoContinueOn: 'Continue with similar: on',
    autoContinueOff: 'Continue with similar: off',
    crossfeed: 'Crossfeed: {level}',
  },
  cmd: {
    radio: 'Track radio (similar to the current one)',
    radioKw: 'radio similar mix station',
    autoContinue: 'Continue with similar on/off',
    autoContinueKw: 'radio similar autoplay keep playing',
    shuffleMode: 'Shuffle: {mode}',
    shuffleModeKw: 'shuffle smart albums random',
    queueToPlaylist: 'Queue → playlist',
    queueToPlaylistKw: 'queue save queue to playlist',
    addCurrent: 'Add current track to playlist…',
    addCurrentKw: 'add playing now current',
    crossfeed: 'Crossfeed: {level}',
    crossfeedKw: 'headphones crossfeed bs2b stereo soundstage',
  },
};

void p;
