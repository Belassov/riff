/**
 * Namespace `backend` — strings the Rust side shows itself (tray, toasts, taskbar, dialogs, errors). The UI sends
 * them to the backend (`setUiLanguage`, src/i18n/boot.ts). Every key here must match a `tr*("key", "English")`
 * call in Rust with the same English text (checked by src/i18n/i18n.test.ts); plurals: `tr_n` + `p({ one, other })`.
 */
import { p } from '../../types';

export const backend = {
  tray: {
    playPause: 'Play / pause',
    next: 'Next',
    prev: 'Previous',
    show: 'Show Riff',
    quit: 'Quit',
  },
  // thumbnail buttons under the taskbar preview (os/taskbar.rs)
  taskbar: {
    prev: 'Previous',
    play: 'Play',
    pause: 'Pause',
    next: 'Next',
  },
  // Windows toasts (system.rs)
  toast: {
    trayHintTitle: 'Riff is minimized to the tray',
    trayHintBody: "Click the icon to bring the window back. Quit is in the icon's menu or Ctrl+Q.",
  },
  // why Windows won't show toasts (os/toast.rs; shown in Settings → System)
  notifications: {
    offForRiff: 'Riff notifications are turned off in Windows settings',
    offForUser: 'notifications are turned off in Windows settings',
    blockedByPolicy: 'notifications are blocked by a system policy',
  },
  // global shortcut problems, shown next to the shortcut (system.rs)
  hotkeys: {
    unparsable: "Couldn't read the shortcut",
    badKey: "This key can't be used for a global shortcut",
    needModifier: 'Add Ctrl or Alt — otherwise the key stops working in other programs',
    reserved: 'Other programs need this shortcut — choose another one',
    duplicate: 'The same shortcut is assigned to another action',
    taken: 'The shortcut is taken by another program or the system',
  },
  discord: {
    badAppId: 'The Application ID is a number of 17–20 digits',
    refused: 'connection refused',
  },
  library: {
    rootIsDataFolder: "This folder can't be added to the library: Riff keeps its own data there ({detail})",
    rootsFailed: "Couldn't change the library folders: {detail}",
  },
  // the startup error screen (lifecycle.rs)
  startup: {
    dbNewerSchema: "The library was created by a newer version of Riff — this version can't open it. Update Riff.",
    dbCorrupt: 'The library file is damaged.',
    dbLocked: 'The library file is in use by another program — maybe another Riff is already running.',
    dbNoAccess: 'No access to the library file.',
    dbFailed: "Couldn't open the library.",
    dataDirReadOnly: "Riff's data folder can't be written to.",
    internalError: 'internal error while opening the library (details in riff.log)',
    renameFailed: "Couldn't rename {path}: {error}",
    fileBusy: 'The file {path} is in use by another program',
    alreadyOpen: 'the library is already open',
    noBackup: 'No backup found',
    restoreFailed: "Couldn't restore from {path}: {error}",
    folderMissing: 'folder not found: {path}',
  },
  // playlist export: the save dialog and the path checks (window.rs, paths_guard.rs)
  import: { dialogTitle: 'Import playlists' },
  export: {
    dialogTitle: 'Export playlist',
    filterName: 'M3U8 playlist',
    needFullPath: 'Enter the full path to the playlist file',
    badExt: 'A playlist can only be exported to an .m3u8 or .m3u file',
    dirMissing: 'Folder not found: {dir}',
    isFolder: '{path} is a folder',
    insideLibrary: "A playlist can't be saved in a library folder ({root}): Riff never writes to music folders. Choose another place.",
  },
  reveal: {
    pathMissing: 'path not found',
  },
  // the name of the play context «files opened with Riff / dropped on the window» (lib.rs)
  sources: {
    openedFiles: 'Opened files',
  },
  // appended to a context name when it continues with similar tracks (listening.rs)
  listening: {
    radioMark: '→ radio',
  },
  stats: {
    unknownArtist: 'Unknown artist',
  },
  engine: {
    stopped: 'The audio engine has stopped',
    restartFailed: "couldn't restart the audio engine",
  },
  // playback errors (riff-engine player.rs, output/wasapi.rs)
  player: {
    openNotFound: "Couldn't open: file not found",
    openNeedsFfmpeg: "Couldn't open: this format needs ffmpeg",
    openUnsupported: "Couldn't open: unsupported format",
    openNoConnection: "Couldn't open: no connection to the source",
    openFileNotResponding: "Couldn't open: the file is not responding",
    openSourceFailed: "Couldn't open the source",
    openFileFailed: "Couldn't open the file",
    openSourceNotResponding: "Couldn't open: the source is not responding",
    decodeError: 'Decoding error: the file is damaged',
    streamStalled: 'The stream broke off: no connection to the source',
    deviceBusy: 'The output device is used by another application',
    deviceLost: 'The output device is disconnected',
    deviceFormat: "The output device doesn't support the required format",
    deviceOpenFailed: "Couldn't open the output device",
    deviceError: 'Output device error',
    trackMissing: 'The track is not in the library',
    decoderCrashed: 'Internal decoder error — playback paused',
    engineCrashed: 'Internal player error — playback paused',
  },
  output: {
    exclusiveForbidden: 'Exclusive mode is not allowed for this device (Windows sound settings)',
  },
  // headphone correction: AutoEQ search / download / import (src-tauri headphones.rs, riff-engine dsp/headphone.rs)
  headphones: {
    responseTooBig: "the server's response is larger than {kb} KB",
    indexFailed: "couldn't load the AutoEQ headphone list: {error}",
    indexUnavailable: 'the AutoEQ headphone list is unavailable',
    bundledSource: '{source} · built-in',
    fileTooBig: 'the file is too large for an equalizer profile',
    importedName: 'Imported profile',
    fileSource: 'file',
    noBundled: 'no built-in profile {key}',
    badId: 'invalid profile id',
    downloadFailed: "couldn't download the profile: {error}",
    noParametric: 'this model has no parametric AutoEQ profile',
    importTitle: 'Correction profile (ParametricEQ.txt / Equalizer APO)',
    noSupportedFilters: 'the file has no supported filters (PK / LSC / HSC needed)',
    noFilterLines: 'no line «Filter: ON PK Fc … Hz Gain … dB Q …» found',
  },
  // album Auto-EQ explanation: reference + reasons (riff-library autoeq.rs; worded when the album panel asks)
  autoeq: {
    albums: p({ one: '{n} album', other: '{n} albums' }),
    cluster: {
      rock: 'rock / metal',
      electronic: 'electronic',
      hiphop: 'hip-hop',
      acoustic: 'acoustic / classical / jazz',
      misc: 'other',
    },
    ref: {
      library: 'whole library · {albums}',
      cluster: '{cluster} · {albums}',
      bySound: '{cluster} (by sound) · {albums}',
      blended: '{cluster} ({albums}) + whole library',
    },
    reason: {
      balanced: 'tonal balance is fine',
      near: 'balance is close to the reference — a light adjustment',
      boomyBass: 'boomy bass',
      thinBass: 'thin bass',
      muddyLowMids: 'muddy lower mids',
      lowMidsDip: 'dip in the lower mids',
      forwardMids: 'forward mids',
      midsDip: 'dip in the mids',
      harshUpperMids: 'harsh upper mids',
      lowPresence: 'little presence',
      brightTop: 'bright top',
      dullTop: 'dull top',
      bandLimit: 'cut-off above {khz} kHz — the top is not boosted',
      weakened: 'the sound is far from the reference (genre?) — correction reduced to {pct} %',
    },
  },
  spotify: {
    unavailable: 'Spotify is unavailable',
    // sign-in (riff-spotify auth.rs; doneTitle … failText = the page the browser shows after the redirect)
    auth: {
      doneTitle: 'Done',
      doneText: 'Riff is connected to Spotify. You can close this window.',
      failTitle: 'Sign-in failed',
      failText: 'Go back to Riff and try again.',
      denied: 'Access was not granted in the browser',
      noCode: 'the answer has no authorization code',
      cancelled: 'sign-in cancelled',
      timedOut: 'sign-in timed out',
      rejected: 'Spotify rejected the authorization: {detail}',
      serverUnavailable: 'the Spotify authorization server is unavailable ({reason})',
      refused: 'Spotify refused the authorization: {detail}',
      noNetwork: 'no network',
      connectionLost: 'connection lost',
      unexpectedAnswer: 'unexpected answer',
      emptyToken: 'empty token',
    },
    // riff-spotify lib.rs
    err: {
      disabled: 'Spotify is off',
      notLoggedIn: 'Spotify: not signed in',
      offline: 'Spotify is unavailable (no network?)',
      rateLimited: 'Spotify limited the request rate — try again later',
      forbidden: 'Spotify: access denied ({detail})',
      notFound: 'Spotify: not found',
      notPremium: 'playback needs Spotify Premium (account type: {type})',
      premiumUnknown: "couldn't check the Spotify account type — playback works only with Premium, try again later",
      crashGuard: 'connecting to Spotify crashed Riff twice — Spotify playback is stopped. Sign out of Spotify and sign in again to retry',
      netThread: "Spotify: couldn't start the network thread",
      taskAborted: 'Spotify: an internal task was interrupted',
      badClientId: 'A Client ID is 32 hexadecimal characters',
      noClientId: 'enter the Client ID first',
      loginRunning: 'sign-in is already in progress',
      portBusy: 'port {addr} is used by another application',
      noBrowser: "couldn't open the browser",
      sessionExpired: 'The Spotify session has expired — sign in again',
      lastConnectCrashed: 'The last connection to Spotify broke off — auto-connect skipped. Play a track to connect',
      connectTimeout: "no connection to Spotify: the server didn't answer in {secs} s",
      needPremium: 'playback needs Spotify Premium',
      badCredentials: 'Spotify rejected the playback sign-in — sign out and sign in again',
      noConnection: 'no connection to Spotify: {error}',
      badPageUrl: 'Spotify API: unexpected page address',
    },
    // streaming (riff-spotify decoder.rs)
    play: {
      noMetadata: 'track metadata unavailable: {error}',
      notAvailable: 'the track is not available in your region or account ({reason})',
      noAudioFile: 'the track has no supported audio file',
      notATrack: 'not a track: {uri}',
      noKey: "Spotify didn't give the decryption key ({error}). Spotify restricts third-party players (librespot) for some accounts",
      downloadFailed: "couldn't download the track: {error}",
      threadFailed: "Spotify: couldn't start the open thread",
      openTimeout: "Spotify didn't answer in {secs} s — the track was not opened",
      openAborted: 'Spotify: opening the track was interrupted',
      noAnswer: "Spotify didn't answer in {secs} s",
      notDecrypted: 'the stream was not decrypted (Spotify rejected the key)',
    },
  },
};
