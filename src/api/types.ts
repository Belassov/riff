/**
 * Riff backend contract — the ONLY shape the UI knows about the backend.
 *
 * Two implementations:
 *   - src/api/tauri.ts → real Rust backend (src-tauri), via invoke() + events
 *   - src/api/mock.ts  → in-browser fake (npm run dev), used for UI work & screenshots
 *
 * Rust mirrors these types in crates/riff-core/src/model.rs with serde(rename_all = "camelCase").
 * If you change a type here, change it there too (and vice versa). Keep fields JSON-friendly.
 */

export type TrackId = number;
export type AlbumId = number;
export type PlaylistId = string;

export interface Track {
  id: TrackId;
  /** Absolute file path. For CUE sub-tracks this is the audio image file. */
  path: string;
  /** CUE sub-track bounds in seconds (absent for normal files). */
  cueStart?: number;
  cueEnd?: number;
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  albumId: AlbumId;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  genre: string;
  /** Seconds (float). */
  duration: number;
  /** Display codec: "FLAC" | "ALAC" | "AAC" | "MP3" | "WavPack" | "DSD64" | "Opus" | "Vorbis" | "WAV" | ... */
  codec: string;
  lossless: boolean;
  sampleRate: number;
  /** null for lossy codecs. */
  bitDepth: number | null;
  channels: number;
  /** kbps, average. */
  bitrate: number | null;
  /** Key for coverUrl(); null = no art (UI draws procedural placeholder). */
  coverKey: string | null;
  rgTrackGain: number | null;
  rgAlbumGain: number | null;
  rgTrackPeak: number | null;
  rgAlbumPeak: number | null;
  playCount: number;
  /** Unix ms or null. */
  lastPlayed: number | null;
  /** Unix ms when first indexed. */
  addedAt: number;
  loved: boolean;
  /** File not found on disk at last check. */
  missing: boolean;
}

export interface Album {
  id: AlbumId;
  title: string;
  artist: string;
  year: number | null;
  coverKey: string | null;
  /** Ordered by disc/track number. */
  trackIds: TrackId[];
}

export interface LibrarySnapshot {
  tracks: Track[];
  albums: Album[];
  /** Folders being indexed. */
  roots: string[];
}

/** Private to the get_library IPC adapter. Indices refer to tables in this response. */
export interface CompactLibrarySnapshot {
  albums: Album[];
  roots: string[];
  /** Exact path prefixes including their final separator. */
  directories: string[];
  tags: Pick<Track, 'albumId' | 'album' | 'albumArtist' | 'year' | 'genre' | 'coverKey'>[];
  formats: Pick<Track, 'codec' | 'lossless' | 'sampleRate' | 'bitDepth' | 'channels'>[];
  tracks: CompactTrack[];
}

interface CompactTrack extends Pick<Track, 'id' | 'title' | 'duration' | 'addedAt'> {
  dir: number;
  file: string;
  tags: number;
  format: number;
  /** Defaults to albumArtist for this row's tags. */
  artist?: string;
  cueStart?: number;
  cueEnd?: number;
  trackNo?: number;
  discNo?: number;
  bitrate?: number;
  rgTrackGain?: number;
  rgAlbumGain?: number;
  rgTrackPeak?: number;
  rgAlbumPeak?: number;
  playCount?: number;
  lastPlayed?: number;
  loved?: boolean;
  missing?: boolean;
}

export type PlaylistKind = 'normal' | 'auto';

export interface Playlist {
  id: PlaylistId;
  name: string;
  kind: PlaylistKind;
  /** For kind 'auto': built-in rule id ('all' | 'hires' | 'recent' | 'most-played' | 'loved') or a smart query. */
  rule?: string;
  /** For 'normal'. For 'auto' the UI computes contents from the library via the rule. */
  trackIds: TrackId[];
  /** Name of the EQ preset auto-applied when playback starts from this playlist (Auto-EQ). */
  eqPreset?: string;
}

export type PlaybackStatus = 'stopped' | 'playing' | 'paused';
export type RepeatMode = 'off' | 'all' | 'one';

export interface PlayContext {
  /** Where the current list came from (playlist id, 'album:<id>', 'search'), for "now playing from X" + Auto-EQ. */
  sourceId: string;
  sourceName: string;
  /** Ordered list being played (after UI sort/filter). Shuffle is applied by the backend. */
  trackIds: TrackId[];
  /** Index into trackIds of the current track. */
  index: number;
}

export interface OutputInfo {
  deviceId: string;
  deviceName: string;
  mode: 'shared' | 'exclusive';
  /** What the device is actually running at (exclusive may differ from shared mix format). */
  sampleRate: number;
  bitDepth: number;
  /** True when samples reach the device untouched (exclusive, no EQ/RG/volume DSP). */
  bitPerfect: boolean;
}

/** Monotonically increasing, process-local identity of one enqueue. */
export type QueueKey = number;
export type QueueGap = 'front' | 'end' | { before: QueueKey } | { after: QueueKey };
export type QueueEdit =
  | { kind: 'insert'; at: QueueGap; ids: TrackId[] }
  | { kind: 'remove' | 'play'; key: QueueKey }
  | { kind: 'move'; key: QueueKey; at: QueueGap }
  /** Table button: null adds if absent, otherwise remove copies through the newest displayed key. */
  | { kind: 'setQueued'; track: TrackId; seen: QueueKey | null }
  | { kind: 'clear' | 'shuffle' }
  | { kind: 'undoShuffle'; before: QueueKey[]; after: QueueKey[] };
export type QueueEditResult =
  | { kind: 'unchanged' | 'applied' }
  | { kind: 'cleared'; ids: TrackId[] }
  | { kind: 'shuffled'; before: QueueKey[]; after: QueueKey[] };

export interface PlayerState {
  status: PlaybackStatus;
  trackId: TrackId | null;
  /** Seconds at `positionAt`. UI interpolates while playing — backend does NOT stream position. */
  position: number;
  /** performance.now()-independent wall clock ms (Date.now()) when `position` was sampled. */
  positionAt: number;
  duration: number;
  /** 0..1 linear UI volume (backend maps to a perceptual curve). */
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  stopAfterCurrent: boolean;
  /** User queue ("+" in rows). Plays before continuing the context. */
  queue: TrackId[];
  /** Parallel to queue, optional when empty. Restoring a session assigns fresh keys. */
  queueKeys?: QueueKey[];
  /** (Wire detail of the Tauri transport: `player:state` events leave out an unchanged `trackIds` list — src-tauri
   *  `wire.rs`; `api/tauri.ts` puts it back, so listeners always get the whole context.) */
  context: PlayContext | null;
  output: OutputInfo | null;
  /** Non-fatal error to surface as a toast (e.g. undecodable file → skipped): a short Russian message without the file path. */
  lastError: string | null;
  /** What kind of error `lastError` is (null when there is none). */
  lastErrorKind: PlayerErrorKind | null;
  /** The track `lastError` is about, if it is about one. */
  lastErrorTrackId: TrackId | null;
  /** File path / URI `lastError` is about (never repeated inside the message). */
  lastErrorPath: string | null;
  /** A slow source is still being opened: `status` is already 'playing' and `trackId` is the new track, but nothing is audible yet and `position` stands still. */
  loading: boolean;
  /**
   * What plays after the current track, in order: the user queue first (its first `UP_NEXT_QUEUE_MAX` entries), then
   * the next `UP_NEXT_LEN` tracks of the context in play order — the engine's fixed shuffle order when shuffling,
   * wrapping with repeat 'all'. A promise: `next()` and the natural track ends play exactly these while nothing is
   * changed; every edit republishes it. Repeat 'one' and stop-after-current are ignored (show a note). Shorter near
   * the end of the context; empty when no track is selected. May hold an id twice (queued twice, a short context on
   * repeat). «The next n tracks» = `upNext.slice(0, n)`; the context part = `upNextContext()` (features/nowplaying/upNext.ts).
   * `playUpNext(index, id)` plays an entry.
   */
  upNext: TrackId[];
}

/** How many context tracks `PlayerState.upNext` announces after the queue (riff-core `UP_NEXT_LEN`). */
export const UP_NEXT_LEN = 5;
/** At most this many queue entries lead `PlayerState.upNext` (riff-core `UP_NEXT_QUEUE_MAX`). */
export const UP_NEXT_QUEUE_MAX = 100;

/**
 * fileNotFound — the file is gone; unsupported — cannot be opened (format / no decoder);
 * decode — opened but damaged; deviceBusy / deviceLost / deviceFormat — output device problems;
 * network — a non-file source is unreachable / timed out; other — anything else.
 */
export type PlayerErrorKind = 'fileNotFound' | 'unsupported' | 'decode' | 'deviceBusy' | 'deviceLost' | 'deviceFormat' | 'network' | 'other';

/** 60 Hz while playing and subscribed. */
export interface VizFrame {
  /** Monotonic milliseconds when the engine sampled the heard clock. Compare times within one stream. */
  heardAtMs: number;
  /** 36 log bands, 31 Hz – 16 kHz, 0..1 (already smoothed is NOT required — UI applies attack/decay). */
  bands: number[];
  peakL: number;
  peakR: number;
  rmsL: number;
  rmsR: number;
  /** Onset strength (positive log-spectral flux of the raw signal, ≈0 steady, 0.3–3 on hits; not auto-gained):
   *  the strongest ≈5.8 ms hop since the previous frame — the beat pulse's input. Absent = derive from `bands`. */
  onset?: number;
  /** Same over the kick region (40–150 Hz). */
  onsetLow?: number;
}

/** Native `player:viz` payload, oldest frame first. Band values are rounded to three decimals on the wire. */
export type VizBatch = VizFrame[];

export interface EqState {
  enabled: boolean;
  /** dB, -12..12 */
  preamp: number;
  /** 10 bands dB at 31,62,125,250,500,1k,2k,4k,8k,16k Hz, -12..12 */
  bands: number[];
  /** Preset name or 'custom'. */
  preset: string;
}

export type ReplayGainMode = 'off' | 'track' | 'album' | 'auto';

export interface AudioSettings {
  deviceId: string | null; // null = system default
  mode: 'shared' | 'exclusive';
  replayGain: ReplayGainMode;
  /** dB applied when ReplayGain is on. */
  rgPreamp: number;
  /** dB applied (ReplayGain on) to tracks without any ReplayGain info. */
  rgPreampNoTags: number;
  /** Clamp gain so peaks never clip. */
  rgPreventClip: boolean;
  gapless: boolean;
  /** 0 = off. Milliseconds. Ignored when gapless album playback. */
  crossfadeMs: number;
  /** How shuffle orders a context: plain random · smart (artists/albums spread apart, tracks not
   *  played recently a little earlier) · whole albums in random order. Default 'random'. */
  shuffleMode: ShuffleMode;
  /** «Автопродолжение похожими»: when the context runs out (repeat off, queue empty) the backend
   *  appends ~20 similar tracks and keeps playing (context name gets «→ радио»). Default off. */
  autoContinue: boolean;
}

export type ShuffleMode = 'random' | 'smart' | 'albums';

/** Headphone crossfeed: a low-passed, slightly delayed share of each channel goes to the other ear. */
export type CrossfeedLevel = 'off' | 'light' | 'medium' | 'strong';

// ---- headphone correction (AutoEQ / Equalizer APO parametric profiles) ----

export type PeqKind = 'peaking' | 'lowShelf' | 'highShelf';

/** One RBJ biquad of a parametric EQ. */
export interface PeqFilter {
  kind: PeqKind;
  freqHz: number;
  q: number;
  gainDb: number;
}

export interface ParametricEq {
  /** Preamp from the profile (informational: the engine computes exact headroom itself). */
  preampDb: number;
  filters: PeqFilter[];
}

/** Measured response of a headphone (AutoEQ CSV, log-spaced, dB). */
export interface FreqCurve {
  freqs: number[];
  raw: number[];
  target: number[];
}

export interface HeadphoneProfile {
  /** `bundled:<key>`, `autoeq:<results path>` or `file:<path>`. */
  id: string;
  name: string;
  /** Measurement source ("oratory1990", "crinacle", …) or "файл". */
  source: string;
  eq: ParametricEq;
  curve: FreqCurve | null;
}

/** Persisted with the audio settings (data/audio.json → headphones). */
export interface HeadphoneSettings {
  enabled: boolean;
  /** Default: the bundled DT 770 PRO profile, preselected but off. */
  profile: HeadphoneProfile | null;
  /** 0..1 scales every filter gain. */
  strength: number;
  /** 0..1 extra scaling of filters below 200 Hz (UI «Сохранить бас» = 1 − bassStrength). */
  bassStrength: number;
  /** Crossfeed, independent of `enabled` and of A/B (stereo output only). Default 'off'. */
  crossfeed: CrossfeedLevel;
}

/** One entry of the AutoEQ results index (online search). */
export interface HeadphoneSearchResult {
  /** AutoEQ results path (or `bundled:<key>`) → downloadHeadphoneProfile(id). */
  id: string;
  name: string;
  source: string;
  rig: string | null;
  form: string;
  /** Already downloaded / bundled (works offline). */
  cached: boolean;
}

export interface OutputDevice {
  id: string;
  name: string;
  isDefault: boolean;
  /** Sample rates the device accepts in exclusive mode (probed). */
  exclusiveRates: number[];
}

export interface ScanProgress {
  phase: 'idle' | 'walking' | 'reading' | 'covers' | 'done';
  done: number;
  total: number;
  currentPath: string | null;
}

export interface TrackDetails {
  track: Track;
  /** All raw tags as key → values. */
  tags: Record<string, string[]>;
  fileSize: number;
  modifiedAt: number;
}

export type AnalyzePhase = 'idle' | 'tracks' | 'curves';

/** Background analysis: loudness (computed ReplayGain for files without RG tags) + spectra (album Auto-EQ), one decode per file. */
export interface AnalyzeProgress {
  running: boolean;
  /**
   * THE overall progress of the pass: tracks fully analysed / all in-library tracks. «Fully analysed» = nothing
   * left to do for the track (it has a current spectrum and its loudness is measured or not needed — the file has
   * ReplayGain tags). Grows album by album; `done === total` exactly when no album is pending. Show this pair
   * (features/settings/analyzeLine.ts); the pairs below are detail.
   */
  done: number;
  total: number;
  /** "Artist — Album" being analysed, null when idle. */
  currentAlbum: string | null;
  /** 'tracks' = decoding albums (`done` grows), 'curves' = computing the Auto-EQ curves (a moment), 'idle' = not running. */
  phase: AnalyzePhase;
  /** In-library tracks with a current spectrum / all in-library tracks (`spectraTotal === total`). */
  spectraDone: number;
  spectraTotal: number;
  /** Albums with an Auto-EQ curve. */
  curves: number;
  /** Loudness alone: tracks measured / tracks that need measuring (files without ReplayGain tags — usually far fewer than `total`). Optional: detail only, absent from older snapshots. */
  loudnessDone?: number;
  loudnessTotal?: number;
}

/** Auto-EQ: off · preset by playlist (`Playlist.eqPreset`, UI side) · per-album tonal balance correction (backend). */
export type AutoEqMode = 'off' | 'playlist' | 'album';

export interface AutoEqSettings {
  mode: AutoEqMode;
  /** 0..1, scales the automatic album curves (default 0.6). */
  strength: number;
}

/** 10 bands dB at the user-EQ frequencies + preamp; applied on top of the user EQ. */
export interface AutoEqCurve {
  bandsDb: number[];
  preampDb: number;
}

/** User override for one album/track: no Auto-EQ, or an own curve (played as set, not scaled by strength). */
export type AutoEqOverride = { kind: 'off' } | { kind: 'curve'; bandsDb: number[]; preampDb: number };

export interface AlbumAutoEq {
  albumId: AlbumId;
  /** Computed correction at 100 % (null = not analysed yet / too little audio). */
  auto: AutoEqCurve | null;
  override: AutoEqOverride | null;
  /** What plays in mode 'album' at the current strength (null = nothing). */
  effective: AutoEqCurve | null;
  /** Album spectrum minus the reference per EQ band, dB (empty = n/a). */
  deviationDb: number[];
  /** Findings: «тонкий низ (−2.1 dB)», «яркий верх (+1.8 dB)», «тональный баланс в норме» … */
  reasons: string[];
  /** «рок / метал · 120 альбомов» or «вся библиотека · 343 альбома». */
  reference: string;
  /** Lossy low-pass detected above this frequency (Hz). */
  bandLimitHz: number | null;
  tracksAnalyzed: number;
  tracksTotal: number;
}

// ---- Windows integration («Система» settings tab; backend-owned, data/system.json) ----

/** Global (system-wide) hotkey actions, in display order. */
export type GlobalAction = 'playPause' | 'next' | 'prev' | 'volUp' | 'volDown' | 'toggleWindow' | 'love';

export interface SystemSettings {
  /** Master switch for the global hotkeys (work while Riff is not focused). */
  globalHotkeys: boolean;
  /** Action → combo in the registry format ('Ctrl+Alt+Space'); '' = not bound. */
  globalKeys: Record<GlobalAction, string>;
  /** Track progress on the taskbar button (paused = yellow). */
  taskbarProgress: boolean;
  closeToTray: boolean;
  minimizeToTray: boolean;
  /** Silent Windows toast on track change while Riff is not focused. */
  trackNotifications: boolean;
  /** Discord Rich Presence (experimental; needs discordAppId). */
  discord: boolean;
  discordAppId: string;
  /** Start with Windows, hidden in the tray. */
  autostart: boolean;
  /** Internal: the one-time «свёрнут в трей» hint has been shown. */
  trayHintShown: boolean;
}

export type DiscordStatus = 'off' | 'noAppId' | 'waiting' | 'connected' | 'error';

/** Live state of the integration (what could not be applied and why). */
export interface SystemStatus {
  /** false in an E2E test instance: hotkeys, tray, autostart, notifications and Discord are not applied. */
  active: boolean;
  /** Action → why its combo is not working (taken by another program, unsupported key …). */
  hotkeyErrors: Partial<Record<GlobalAction, string>>;
  discord: DiscordStatus;
  discordUser: string | null;
  discordError: string | null;
  autostartError: string | null;
  notificationError: string | null;
}

// ---- listening history & stats (backend: riff-library history.rs; UI: src/features/stats) ----

/** Time window of the stats page: last 7 / 30 / 365 days or everything. */
export type StatsRange = 'week' | 'month' | 'year' | 'all';

/** One row of a top list (artist / album / track) or of «новое за период». */
export interface StatsEntry {
  title: string;
  /** Artist for albums / tracks; empty for artists. */
  subtitle: string;
  coverKey: string | null;
  plays: number;
  /** Really listened seconds. */
  seconds: number;
  /** Tracks: the track. Artists / albums: null. */
  trackId: TrackId | null;
  /** Albums: the album. Artists: their most played album (cover + fallback navigation). */
  albumId: AlbumId | null;
}

export interface HistoryStats {
  range: StatsRange;
  /** Start of the window, unix ms (null = all time). */
  from: number | null;
  plays: number;
  seconds: number;
  /** Distinct tracks / artists / albums listened in the window. */
  tracks: number;
  artists: number;
  albums: number;
  topArtists: StatsEntry[];
  topAlbums: StatsEntry[];
  topTracks: StatsEntry[];
  /** 7 × 24 listened seconds, index = weekday (Mon = 0) × 24 + local hour. */
  heat: number[];
  /** Listened seconds by quality: hi-res, other lossless, lossy. */
  hiresSeconds: number;
  losslessSeconds: number;
  lossySeconds: number;
  codecs: Array<{ codec: string; seconds: number }>;
  /** «Новое за период»: heard for the first time ever inside the window (0 for 'all'). */
  newTracks: number;
  newAlbums: number;
  newArtists: number;
  /** Up to 8 of the new albums, most played first. */
  newAlbumList: StatsEntry[];
  /** Consecutive days with at least one play, ending today or yesterday; and the record. */
  streak: number;
  bestStreak: number;
  /** All-time numbers (to tell "no history yet" from "nothing in this range"). */
  totalPlays: number;
  firstPlayAt: number | null;
}

// ---- library tools: duplicate finder ----

/** Tracks that look like the same recording; `tracks` are ordered best quality first. */
export interface DuplicateGroup {
  tracks: Array<{ id: TrackId; /** Bytes on disk (0 for CUE virtual tracks). */ fileSize: number }>;
}

// ---- recovery: startup error screen, engine restart (src-tauri/src/lifecycle.rs, recover.rs) ----

/** The backend could not start (library.sqlite corrupt / locked / from a newer Riff, or the data folder is unusable). */
export interface StartupError {
  kind: 'database' | 'dataDir';
  /** Machine-readable cause: the file is damaged / from a newer Riff / held by another program / not accessible. */
  reason: 'corrupt' | 'newerSchema' | 'locked' | 'io' | 'other';
  /** One sentence for the user. */
  message: string;
  /** The underlying error text (small print). */
  detail: string;
  dbPath: string;
  dataDir: string;
  /** «Начать с новой базой» is possible (the unreadable file is moved aside, never deleted). */
  canReset: boolean;
  /** File name of the newest pre-migration backup (`library.sqlite.pre-v<N>-<YYYYMMDD-HHMMSS UTC>.bak`) → «Восстановить из резервной копии». */
  backup: string | null;
}

/** `library:scanIssues`: the last scan could not read some folders / files. Nothing was removed for them; the next scan retries. */
export interface ScanIssues { walkErrors: number; readErrors: number }

/** `alive: false` = an engine thread died: transport commands do nothing until `restartEngine()`. */
export interface EngineStatus { alive: boolean; reason: string | null }

/**
 * Sleep timer — runs in the backend (src-tauri `sleep.rs`: it keeps time while the window is hidden, when the page's
 * timers are throttled). Pauses at `endsAt` after a 20 s volume fade, then puts the volume back; moving the volume
 * during the fade cancels it. Not persisted.
 */
export interface SleepTimer {
  /** When playback pauses (unix ms). null = off. */
  endsAt: number | null;
  /** The preset (minutes) the running timer was started with; null once extended, or when off. */
  minutes: number | null;
  /** `sleep:state` events only: the timer just ended by itself — 'stopped' (paused) or 'cancelled' (volume moved during the fade). */
  ended: 'stopped' | 'cancelled' | null;
  /** True when armed to stop cleanly at the end of the currently playing album. */
  afterAlbum?: boolean;
}

/** Events pushed from backend → UI. */
export interface BackendEvents {
  'engine:status': EngineStatus;
  'startup:error': StartupError;
  'library:scanIssues': ScanIssues;
  'player:state': PlayerState;
  /** The adapter delivers each frame of the native batch separately, in order. */
  'player:viz': VizFrame;
  /** Structural change (scan, roots, covers setting …). The Tauri backend sends a tiny
   *  invalidation and src/api/tauri.ts re-fetches getLibrary() — listeners still get the snapshot. */
  'library:changed': LibrarySnapshot;
  /** Only these tracks changed (play count / last played after a play, ♥). Replace them by id. */
  'library:patch': { tracks: Track[] };
  'library:analyze': AnalyzeProgress;
  'library:scan': ScanProgress;
  'playlists:changed': Playlist[];
  /** Files dropped from Explorer / opened via "Open with" were indexed. play=true → backend already started them. */
  'files:dropped': { trackIds: TrackId[]; play: boolean };
  /** A play was added to the listening history, or the history was cleared (stats page re-fetches). */
  'history:changed': null;
  /** Files from Explorer hover over the window (active) / left or were dropped (active=false) → DropOverlay. */
  'files:drag': { active: boolean; count: number };
  'system:status': SystemStatus;
  /** The sleep timer changed (a command, the fade's «I'm awake», or it ended: `ended`). */
  'sleep:state': SleepTimer;
  /** Windows audio endpoints changed (DAC/headphones plugged in, removed, or default switched). */
  'audio:devices': null;
}

export type Unsubscribe = () => void;

export interface Backend {
  readonly kind: 'tauri' | 'mock';

  // ---- library ----
  getLibrary(): Promise<LibrarySnapshot>;
  setLibraryRoots(roots: string[]): Promise<void>;
  /** Incremental rescan (only changed files). full=true re-reads every file. */
  rescan(full?: boolean): Promise<void>;
  getTrackDetails(id: TrackId): Promise<TrackDetails>;
  setLoved(id: TrackId, loved: boolean): Promise<void>;
  /** URL usable in <img src>. size = target px (backend serves a cached thumbnail ≥ size). */
  coverUrl(coverKey: string, size: number): string;
  /** Peaks 0..1, fixed length (backend decides, ≥ 512). Cached. `prefetch` = the next track, asked ahead of time:
   *  computed only while nothing else is, yields to normal requests (it rejects then — not an error to show). */
  getWaveform(id: TrackId, prefetch?: boolean): Promise<number[]>;
  /** Prefer stylized custom covers (custom_covers/) — changes cover keys → emits library:changed. */
  setCustomCovers(on: boolean): Promise<void>;
  /** Start the loudness analysis pass now (full=true forgets computed values and redoes all). */
  analyzeLoudness(full?: boolean): Promise<void>;
  getAnalyzeProgress(): Promise<AnalyzeProgress>;

  // ---- auto-EQ (per-album tonal balance) ----
  getAlbumAutoEq(albumId: AlbumId): Promise<AlbumAutoEq>;
  /** null = back to the automatic curve. Applies immediately. */
  setAlbumAutoEqOverride(albumId: AlbumId, value: AutoEqOverride | null): Promise<void>;
  setAutoEqSettings(s: AutoEqSettings): Promise<void>;
  /** Rebuild the album curves from stored spectra; full=true re-measures every file (background). */
  recomputeAutoEq(full?: boolean): Promise<void>;

  // ---- playlists ----
  getPlaylists(): Promise<Playlist[]>;
  createPlaylist(name: string, trackIds: TrackId[]): Promise<Playlist>;
  renamePlaylist(id: PlaylistId, name: string): Promise<void>;
  deletePlaylist(id: PlaylistId): Promise<void>;
  /** Replace contents (used for add/remove/reorder/undo — keeps the contract tiny). */
  setPlaylistTracks(id: PlaylistId, trackIds: TrackId[]): Promise<void>;
  /** Reorder sidebar. */
  setPlaylistOrder(ids: PlaylistId[]): Promise<void>;
  setPlaylistEqPreset(id: PlaylistId, preset: string | null): Promise<void>;
  /** Import .m3u/.m3u8 files as new playlists. */
  importPlaylistFiles(paths: string[]): Promise<Playlist[]>;
  /** `trackIds` = contents to write (required for smart playlists: their rule is evaluated only in the UI).
   *  `path` comes from `pickSavePath`. The backend refuses anything but an absolute .m3u8/.m3u path in an existing
   *  folder outside the library roots (Riff never writes into music folders). Resolves with the path written. */
  exportPlaylist(id: PlaylistId, path: string, trackIds?: TrackId[]): Promise<string>;
  /** New user-defined smart playlist: kind 'auto', rule `smart:<json>` (src/features/smart/evaluate.ts). */
  createSmartPlaylist(name: string, rule: string): Promise<Playlist>;
  /** Replace the rule of a smart playlist (built-in auto playlists are refused). */
  setPlaylistRule(id: PlaylistId, rule: string): Promise<void>;
  /** Atomically update a smart playlist's name and rule in one transaction. */
  updateSmartPlaylist(id: PlaylistId, name: string, rule: string): Promise<void>;
  /** Copy of a normal or user smart playlist (items or rule + Auto-EQ preset), placed right below it.
   *  Built-in auto playlists are refused — snapshot them with `createPlaylist(name, resolvedIds)`. */
  duplicatePlaylist(id: PlaylistId, name: string): Promise<Playlist>;
  /** A user smart playlist becomes a normal one holding `trackIds` (same id, name, place, preset).
   *  Resolves with its old rule — pass it to `unfreezePlaylist` to undo. */
  freezePlaylist(id: PlaylistId, trackIds: TrackId[]): Promise<string>;
  /** Undo of `freezePlaylist`: the normal playlist gets the smart `rule` back (its stored items are dropped). */
  unfreezePlaylist(id: PlaylistId, rule: string): Promise<void>;

  // ---- library tools: history / stats, duplicates, missing files ----
  /** Aggregates for the stats page (cached in the backend until the history or library changes). */
  historyStats(range: StatsRange): Promise<HistoryStats>;
  /** «Вести историю прослушиваний» (default on). Off = no new history rows; existing ones stay. */
  setHistoryEnabled(on: boolean): Promise<void>;
  /** Delete the whole listening history (play counts / last played are not touched). */
  clearHistory(): Promise<void>;
  /** Groups of tracks that are the same recording (normalized artist + title, duration within 2 s). Read-only. */
  findDuplicates(sameAlbum: boolean): Promise<DuplicateGroup[]>;
  /** Forget tracks whose files are gone (database rows + playlist entries only). Returns how many were removed. */
  removeMissingTracks(ids: TrackId[]): Promise<number>;

  // ---- player ----
  getPlayerState(): Promise<PlayerState>;
  playContext(ctx: PlayContext): Promise<void>;
  togglePlay(): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  next(): Promise<void>;
  /**
   * Play entry `index` of `PlayerState.upNext` now; ignored when that entry is no longer `trackId` (the list moved on).
   * A context entry: the play order jumps there (the tracks before it count as skipped, `prev` walks back over them;
   * the queue stays). A queue entry: it plays and leaves the queue.
   */
  playUpNext(index: number, trackId: TrackId): Promise<void>;
  /** >3 s into the track → restart, else previous. */
  prev(): Promise<void>;
  seek(seconds: number): Promise<void>;
  setVolume(volume01: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  setShuffle(on: boolean): Promise<void>;
  setRepeat(mode: RepeatMode): Promise<void>;
  setStopAfterCurrent(on: boolean): Promise<void>;
  /** Explicit full replacement (e.g. test setup). Interactive edits use editQueue. */
  setQueue(trackIds: TrackId[]): Promise<void>;
  /** Applies to the current queue. Missing move anchors are a no-op. Inserts with a missing anchor append. */
  editQueue(edit: QueueEdit): Promise<QueueEditResult>;
  /** Insert at front of queue ("play next"). */
  playNext(trackIds: TrackId[]): Promise<void>;
  /** Append to queue. */
  enqueue(trackIds: TrackId[]): Promise<void>;

  // ---- audio ----
  getEq(): Promise<EqState>;
  setEq(eq: EqState): Promise<void>;
  getAudioSettings(): Promise<AudioSettings>;
  setAudioSettings(s: AudioSettings): Promise<void>;
  listOutputDevices(): Promise<OutputDevice[]>;
  /** Start/stop the 60 Hz viz stream (stop when panel hidden/minimized to save CPU). */
  setVizEnabled(on: boolean): Promise<void>;
  /** Sleep timer (see `SleepTimer`). `sleepStart` (re)starts it `minutes` from now; `sleepExtend` pushes a running one
   *  back (starts one when off); both and `sleepCancel` undo a fade in progress. Each also sends `sleep:state`. */
  getSleepTimer(): Promise<SleepTimer>;
  sleepStart(minutes: number): Promise<SleepTimer>;
  sleepExtend(minutes: number): Promise<SleepTimer>;
  sleepAfterAlbum(): Promise<SleepTimer>;
  sleepCancel(): Promise<SleepTimer>;
  /** Up to `n` library tracks that sound like the seeds (oldest → newest; spectrum + loudness + genre +
   *  year + shared playlists, artist-diverse, slightly random). Never returns the seeds or `exclude`. */
  similarTracks(seedIds: TrackId[], n: number, exclude?: TrackId[]): Promise<TrackId[]>;

  // ---- headphone correction ----
  getHeadphoneSettings(): Promise<HeadphoneSettings>;
  /** Persist + apply (engine: ReplayGain → headphone EQ → auto-EQ → user EQ → volume). */
  setHeadphoneSettings(s: HeadphoneSettings): Promise<void>;
  /** A/B compare: temporarily bypass the correction (not persisted; click-free crossfade). */
  setHeadphoneBypass(on: boolean): Promise<void>;
  /** Search the AutoEQ results index (~8.8k entries, fetched from GitHub on demand, cached in data/headphones/). */
  searchHeadphoneProfiles(query: string): Promise<HeadphoneSearchResult[]>;
  /** Download (or load from cache) a profile by search-result id. Does not select it. */
  downloadHeadphoneProfile(id: string): Promise<HeadphoneProfile>;
  /** Parse a local ParametricEQ.txt / Equalizer APO config. No path → native file dialog; null = cancelled. */
  importHeadphoneProfile(path?: string): Promise<HeadphoneProfile | null>;

  // ---- app / os ----
  /** UI settings blob (theme, layout, scroll positions …) persisted in data/ui.json. */
  loadUiState(): Promise<unknown | null>;
  saveUiState(state: unknown): Promise<void>;
  revealInExplorer(path: string): Promise<void>;
  /** Native title-bar colours (Windows 11 DWM). */
  setWindowChrome(c: { caption: string; text: string; border: string; dark: boolean }): Promise<void>;
  /** Frameless always-on-top mini player (default 400×330 logical px, or `size`); off restores the window. */
  setMiniMode(on: boolean, size?: { width: number; height: number }): Promise<void>;
  pickFolder(): Promise<string | null>;
  /** Native multi-file dialog for importing .m3u / .m3u8 playlists. Empty array = cancelled. */
  pickPlaylistFiles(): Promise<string[]>;
  /** Native «Сохранить как» dialog (playlist export). null = cancelled. */
  pickSavePath(defaultName: string): Promise<string | null>;

  // ---- recovery ----
  /** null = the backend started normally. Checked first thing at boot (main.tsx → features/startup). */
  getStartupError(): Promise<StartupError | null>;
  /** Try to start again; null = the backend is up now. */
  startupRetry(): Promise<StartupError | null>;
  /** Move the unreadable library.sqlite aside (`library.sqlite.bad-<ts>`) and start with an empty library. */
  startupResetDatabase(): Promise<StartupError | null>;
  /** Put the newest pre-migration backup in place of the database (the current file is moved aside, the backup is kept) and start. */
  startupRestoreBackup(): Promise<StartupError | null>;
  openDataFolder(): Promise<void>;
  getEngineStatus(): Promise<EngineStatus>;
  /** New audio engine with the same settings; the session comes back paused where it stopped. */
  restartEngine(): Promise<EngineStatus>;

  // ---- Windows integration ----
  getSystemSettings(): Promise<SystemSettings>;
  /** Persist (data/system.json) + apply live; resolves with the resulting status (e.g. hotkey conflicts). */
  setSystemSettings(s: SystemSettings): Promise<SystemStatus>;
  getSystemStatus(): Promise<SystemStatus>;
  /** First paint done → the backend shows the window (unless started with `--minimized`: stays in the tray). */
  uiReady(): Promise<void>;
  /** Quit for real (also when «Закрывать в трей» is on). */
  quitApp(): Promise<void>;

  // ---- language (src/i18n) ----
  /** The user's Windows UI languages in preference order (BCP 47: ["de-DE", "en-US"]); test mode: `RIFF_TEST_LANG`. */
  getSystemLocale(): Promise<string[]>;
  /** The UI language in use + the `backend` dictionary for it (flat keys, English filled in): tray, toasts, taskbar, dialogs, errors. Not persisted by the backend. */
  setUiLanguage(lang: string, strings: Record<string, string>): Promise<void>;

  on<K extends keyof BackendEvents>(event: K, cb: (payload: BackendEvents[K]) => void): Unsubscribe;
}
