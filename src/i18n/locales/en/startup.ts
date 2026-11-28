/** Namespace `startup` — the blocking startup error screen and the audio-engine bar. See src/i18n/TRANSLATING.md. */
export const startup = {
  kicker: "Riff didn't start",
  title: {
    database: "The library can't be opened",
    dataDir: 'The data folder is unavailable',
  },
  /** One sentence per structured reason (`StartupError.reason`); the backend's own `message` goes under Details. */
  msg: {
    corrupt: 'The library file is damaged.',
    newerSchema: "The library was created by a newer version of Riff — this version can't open it. Update Riff.",
    locked: 'The library file is in use by another program — maybe another Riff is already running.',
    io: 'No access to the library file.',
    failed: "Couldn't open the library.",
    dataDir: "Riff's data folder can't be written to.",
  },
  hint: {
    database: "This file holds your playlists, play counts and ♥. Your music files are fine — Riff never changes them.",
    dataDir: "Riff keeps its settings and library in this folder next to the program. Check that it isn't read-only and that the drive is connected.",
  },
  fact: {
    file: 'File',
    folder: 'Folder',
    backup: 'Backup',
  },
  note: {
    retry: 'Still failing: the same error.',
    reset: "Couldn't start with a new library.",
    restore: "The backup couldn't be opened either.",
  },
  busy: {
    retry: 'Trying…',
    reset: 'Creating…',
    restore: 'Restoring…',
  },
  act: {
    openData: 'Open data folder',
    restore: 'Restore from backup…',
    restoreShort: 'Restore from backup',
    reset: 'Start with a new library…',
    resetShort: 'Start with a new library',
  },
  /** `{name}` = the moved-aside file («library.sqlite.bad-…»), `{when}` = the backup's date. */
  confirm: {
    reset: 'The current file stays next to it as {name} — you can bring it back. Riff will start with an empty library: you will need to choose your music folders again, and playlists and statistics start from zero.',
    restore: 'The library will go back to the state in the backup — Riff made it before the last database upgrade. Playlists and statistics changed since then are not in it. The current file stays next to it as {name}, and the backup is kept too.',
    restoreDated: 'The library will go back to the state in the backup from {when} — Riff made it before the last database upgrade. Playlists and statistics changed since then are not in it. The current file stays next to it as {name}, and the backup is kept too.',
  },
  /** Plain sentences for common Windows error codes (explain.ts). */
  os: {
    noAccess: 'Windows does not let Riff write here. This happens when the program sits in «Program Files» or in a read-only folder — move Riff to your own folder or grant write access.',
    notFound: 'The folder was not found — the drive may be disconnected or the folder renamed.',
    writeProtected: 'The drive is write-protected.',
    notReady: 'The drive is not ready — the device seems to be disconnected.',
    inUse: 'The file is in use by another program. Close it (or the second Riff) and try again.',
    diskFull: 'There is no space left on the drive.',
    network: 'The network folder is unavailable right now.',
    badPath: 'The folder path is invalid or too long.',
    fileInPlace: 'A file with the same name sits where the folder should be — rename or remove it.',
    diskErrors: 'The drive reports read errors — it may be damaged.',
    antivirus: 'An antivirus or Windows protection is blocking access.',
    locked: 'The file is unavailable: it is open or locked by the system.',
  },
  engine: {
    down: 'The audio engine stopped',
    restart: 'Restart',
    restarting: 'Restarting…',
    restarted: 'Audio engine restarted',
    restartFailed: "Couldn't restart the audio engine",
    restartFailedWith: "Couldn't restart the audio engine: {error}",
  },
  cmd: {
    restartEngine: 'Restart audio engine',
    restartEngineKw: 'sound gone not playing engine restart',
  },
};
