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

export type PlaylistKind = 'normal' | 'auto';

export interface Playlist {
  id: PlaylistId;
  name: string;
  kind: PlaylistKind;
  /** For kind 'auto': built-in rule id ('all' | 'hires' | 'recent' | 'most-played' | 'loved' | 'forgotten') or a smart query. */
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
  context: PlayContext | null;
  output: OutputInfo | null;
  /** Non-fatal error to surface as a toast (e.g. undecodable file → skipped). */
  lastError: string | null;
}

/** 60 Hz while playing and subscribed. */
export interface VizFrame {
  /** 36 log bands, 31 Hz – 16 kHz, 0..1 (already smoothed is NOT required — UI applies attack/decay). */
  bands: number[];
  peakL: number;
  peakR: number;
  rmsL: number;
  rmsR: number;
}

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

/** Background loudness analysis (computed ReplayGain for files without RG tags). */
export interface AnalyzeProgress {
  running: boolean;
  /** Tracks analysed / tracks needing analysis (in-library files without ReplayGain tags). */
  done: number;
  total: number;
  /** "Artist — Album" being analysed, null when idle. */
  currentAlbum: string | null;
}

/** Events pushed from backend → UI. */
export interface BackendEvents {
  'player:state': PlayerState;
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
}

export type Unsubscribe = () => void;

export interface Backend {
  readonly kind: 'tauri' | 'mock';

  // ---- library ----
  getLibrary(): Promise<LibrarySnapshot>;
  setLibraryRoots(roots: string[]): Promise<void>;
  /** Incremental rescan (only changed files). full=true re-reads every file. */
  rescan(full?: boolean): Promise<void>;
  /** Files/folders dropped from Explorer → indexed (if new) → track ids in drop order. */
  importPaths(paths: string[]): Promise<TrackId[]>;
  getTrackDetails(id: TrackId): Promise<TrackDetails>;
  setLoved(id: TrackId, loved: boolean): Promise<void>;
  /** URL usable in <img src>. size = target px (backend serves a cached thumbnail ≥ size). */
  coverUrl(coverKey: string, size: number): string;
  /** Peaks 0..1, fixed length (backend decides, ≥ 512). Cached. */
  getWaveform(id: TrackId): Promise<number[]>;
  /** Prefer stylized custom covers (custom_covers/) — changes cover keys → emits library:changed. */
  setCustomCovers(on: boolean): Promise<void>;
  /** Start the loudness analysis pass now (full=true forgets computed values and redoes all). */
  analyzeLoudness(full?: boolean): Promise<void>;
  getAnalyzeProgress(): Promise<AnalyzeProgress>;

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
  exportPlaylist(id: PlaylistId, path: string): Promise<void>;

  // ---- player ----
  getPlayerState(): Promise<PlayerState>;
  playContext(ctx: PlayContext): Promise<void>;
  togglePlay(): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  next(): Promise<void>;
  /** >3 s into the track → restart, else previous. */
  prev(): Promise<void>;
  seek(seconds: number): Promise<void>;
  setVolume(volume01: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  setShuffle(on: boolean): Promise<void>;
  setRepeat(mode: RepeatMode): Promise<void>;
  setStopAfterCurrent(on: boolean): Promise<void>;
  setQueue(trackIds: TrackId[]): Promise<void>;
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

  on<K extends keyof BackendEvents>(event: K, cb: (payload: BackendEvents[K]) => void): Unsubscribe;
}
