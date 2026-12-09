/**
 * Real backend: thin wrappers over Tauri commands defined in src-tauri/src/commands.rs.
 * Naming rule: TS method `fooBar(a, b)` → Rust `#[tauri::command] fn foo_bar(a, b)`.
 * Tauri converts camelCase arg names to snake_case automatically.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { inflateLibrary } from './librarySnapshot';
import type { Backend, BackendEvents, CompactLibrarySnapshot, PlayerState, TrackId, VizBatch, VizFrame } from './types';

const call = <T = void>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);

const getLibrary = async () => inflateLibrary(await call<CompactLibrarySnapshot>('get_library'));

/**
 * `player:state` on the wire (src-tauri/src/wire.rs): the context's id list (≈ 21 KB per event with a 4 k library) is
 * sent once per revision; later events with the same list carry `contextSame` + `contextRev` and an empty `trackIds`.
 * The list is kept here and put back, so listeners always get a whole `PlayerState` — and the SAME array while the
 * list is unchanged. `null` = an unchanged list we do not have (the UI started mid-session): fetch the whole state.
 */
type WireState = PlayerState & { contextRev?: number; contextSame?: boolean };
let ctxIds: { rev: number; ids: TrackId[] } | null = null;
export function inflateState(w: WireState): PlayerState | null {
  const { contextRev, contextSame, ...s } = w;
  if (contextRev == null || !s.context) return s;
  if (contextSame) {
    if (ctxIds?.rev !== contextRev) return null;
    s.context = { ...s.context, trackIds: ctxIds.ids };
  } else if (!ctxIds || contextRev >= ctxIds.rev) {
    ctxIds = { rev: contextRev, ids: s.context.trackIds };
  }
  return s;
}

/** `get_library` fetches in flight (started by `library:invalidated`); `library:scan` waits for them before saying `done`. */
const libraryPulls = new Set<Promise<void>>();

export function createTauriBackend(): Backend {
  return {
    kind: 'tauri',
    getLibrary,
    setLibraryRoots: (roots) => call('set_library_roots', { roots }),
    rescan: (full = false) => call('rescan', { full }),
    getTrackDetails: (id) => call('get_track_details', { id }),
    setLoved: (id, loved) => call('set_loved', { id, loved }),
    // Served by the custom `riff` URI scheme registered in src-tauri (Windows form: http://riff.localhost/...).
    coverUrl: (coverKey, size) => `http://riff.localhost/cover/${encodeURIComponent(coverKey)}?s=${Math.round(size)}`,
    getWaveform: (id, prefetch) => call('get_waveform', { id, prefetch: prefetch ?? false }),
    setCustomCovers: (on) => call('set_custom_covers', { on }),
    analyzeLoudness: (full = false) => call('analyze_loudness', { full }),
    getAnalyzeProgress: () => call('get_analyze_progress'),
    getAlbumAutoEq: (albumId) => call('get_album_auto_eq', { albumId }),
    setAlbumAutoEqOverride: (albumId, value) => call('set_album_auto_eq_override', { albumId, value }),
    setAutoEqSettings: (settings) => call('set_auto_eq_settings', { settings }),
    recomputeAutoEq: (full = false) => call('recompute_auto_eq', { full }),

    getPlaylists: () => call('get_playlists'),
    createPlaylist: (name, trackIds) => call('create_playlist', { name, trackIds }),
    renamePlaylist: (id, name) => call('rename_playlist', { id, name }),
    deletePlaylist: (id) => call('delete_playlist', { id }),
    setPlaylistTracks: (id, trackIds) => call('set_playlist_tracks', { id, trackIds }),
    setPlaylistOrder: (ids) => call('set_playlist_order', { ids }),
    setPlaylistEqPreset: (id, preset) => call('set_playlist_eq_preset', { id, preset }),
    importPlaylistFiles: (paths) => call('import_playlist_files', { paths }),
    exportPlaylist: (id, path, trackIds) => call('export_playlist', { id, path, trackIds: trackIds ?? null }),
    createSmartPlaylist: (name, rule) => call('create_smart_playlist', { name, rule }),
    setPlaylistRule: (id, rule) => call('set_playlist_rule', { id, rule }),
    updateSmartPlaylist: (id, name, rule) => call('update_smart_playlist', { id, name, rule }),
    duplicatePlaylist: (id, name) => call('duplicate_playlist', { id, name }),
    freezePlaylist: (id, trackIds) => call('freeze_playlist', { id, trackIds }),
    unfreezePlaylist: (id, rule) => call('unfreeze_playlist', { id, rule }),
    historyStats: (range) => call('history_stats', { range }),
    setHistoryEnabled: (on) => call('set_history_enabled', { on }),
    clearHistory: () => call('clear_history'),
    findDuplicates: (sameAlbum) => call('find_duplicates', { sameAlbum }),
    removeMissingTracks: (ids) => call('remove_missing_tracks', { ids }),

    getPlayerState: async () => inflateState(await call<WireState>('get_player_state'))!,
    playContext: (ctx) => call('play_context', { ctx }),
    togglePlay: () => call('toggle_play'),
    play: () => call('play'),
    pause: () => call('pause'),
    stop: () => call('stop'),
    next: () => call('next'),
    playUpNext: (index, trackId) => call('play_up_next', { index, trackId }),
    prev: () => call('prev'),
    seek: (seconds) => call('seek', { seconds }),
    setVolume: (volume) => call('set_volume', { volume }),
    setMuted: (muted) => call('set_muted', { muted }),
    setShuffle: (on) => call('set_shuffle', { on }),
    setRepeat: (mode) => call('set_repeat', { mode }),
    setStopAfterCurrent: (on) => call('set_stop_after_current', { on }),
    setQueue: (trackIds) => call('set_queue', { trackIds }),
    editQueue: (edit) => call('edit_queue', { edit }),
    playNext: (trackIds) => call('play_next', { trackIds }),
    enqueue: (trackIds) => call('enqueue', { trackIds }),

    getEq: () => call('get_eq'),
    setEq: (eq) => call('set_eq', { eq }),
    getAudioSettings: () => call('get_audio_settings'),
    setAudioSettings: (settings) => call('set_audio_settings', { settings }),
    listOutputDevices: () => call('list_output_devices'),
    setVizEnabled: (on) => call('set_viz_enabled', { on }),
    getSleepTimer: () => call('get_sleep_timer'),
    sleepStart: (minutes) => call('sleep_start', { minutes }),
    sleepExtend: (minutes) => call('sleep_extend', { minutes }),
    sleepAfterAlbum: () => call('sleep_after_album'),
    sleepCancel: () => call('sleep_cancel'),
    similarTracks: (seedIds, n, exclude = []) => call('similar_tracks', { seedIds, n, exclude }),

    getHeadphoneSettings: () => call('get_headphone_settings'),
    setHeadphoneSettings: (settings) => call('set_headphone_settings', { settings }),
    setHeadphoneBypass: (on) => call('set_headphone_bypass', { on }),
    searchHeadphoneProfiles: (query) => call('search_headphone_profiles', { query }),
    downloadHeadphoneProfile: (id) => call('download_headphone_profile', { id }),
    importHeadphoneProfile: (path) => call('import_headphone_profile', { path: path ?? null }),

    loadUiState: () => call('load_ui_state'),
    saveUiState: (state) => call('save_ui_state', { state }),
    revealInExplorer: (path) => call('reveal_in_explorer', { path }),
    setWindowChrome: (c) => call('set_window_chrome', { chrome: c }),
    setMiniMode: (on, size) => call('set_mini_mode', { on, width: size?.width ?? null, height: size?.height ?? null }),
    pickFolder: () => call('pick_folder'),
    pickPlaylistFiles: () => call('pick_playlist_files'),
    pickSavePath: (defaultName) => call('pick_save_path', { defaultName }),

    getStartupError: () => call('get_startup_error'),
    startupRetry: () => call('startup_retry'),
    startupResetDatabase: () => call('startup_reset_database'),
    startupRestoreBackup: () => call('startup_restore_backup'),
    openDataFolder: () => call('open_data_folder'),
    getEngineStatus: () => call('get_engine_status'),
    restartEngine: () => call('restart_engine'),

    getSystemSettings: () => call('get_system_settings'),
    setSystemSettings: (settings) => call('set_system_settings', { settings }),
    getSystemStatus: () => call('get_system_status'),
    uiReady: () => call('ui_ready'),
    quitApp: () => call('quit_app'),
    getSystemLocale: () => call('get_system_locale'),
    setUiLanguage: (lang, strings) => call('set_ui_language', { lang, strings }),

    on: (event, cb) => {
      let un: (() => void) | null = null; let dead = false;
      if (event === 'library:changed') {
        // Pull the snapshot over IPC after invalidation, coalescing bursts into one fetch.
        // A pull asked for while one is running returns the RUNNING pull (which fetches once more at its end), so
        // `library:scan` `done` waits for the snapshot that includes its changes, not for an older one.
        let running: Promise<void> | null = null, again = false;
        const pull = (): Promise<void> => {
          if (running) { again = true; return running; }
          running = (async () => {
            try {
              do {
                again = false;
                const snapshot = await getLibrary();
                if (!dead) (cb as (p: BackendEvents['library:changed']) => void)(snapshot);
              } while (again && !dead);
            } catch (err) { console.warn('get_library failed', err); } finally { running = null; }
          })();
          return running;
        };
        listen('library:invalidated', () => { const p = pull(); libraryPulls.add(p); void p.finally(() => libraryPulls.delete(p)); }).then((u) => { if (dead) u(); else un = u; });
        return () => { dead = true; un?.(); };
      }
      if (event === 'library:scan') {
        // The backend says "invalidated" and then "scan done" back to back, but the snapshot arrives later
        // (an IPC round trip). Deliver the scan events in order and hold `done` until the snapshot it
        // announced has been applied — «scan finished» must mean «the library on screen is the new one»
        // (a 4 ms scan of a tiny first folder used to end before its tracks were there: no «Библиотека готова»).
        let chain: Promise<void> = Promise.resolve();
        const deliver = cb as (p: BackendEvents['library:scan']) => void;
        listen<BackendEvents['library:scan']>('library:scan', (e) => {
          chain = chain.then(async () => {
            // (bounded: a snapshot that never arrives must not leave the scan indicator spinning)
            if (e.payload.phase === 'done' && libraryPulls.size) await Promise.race([Promise.allSettled([...libraryPulls]), new Promise((r) => setTimeout(r, 10_000))]);
            if (!dead) deliver(e.payload);
          }).catch((err) => console.warn('library:scan listener failed', err));
        }).then((u) => { if (dead) u(); else un = u; });
        return () => { dead = true; un?.(); };
      }
      if (event === 'player:viz') {
        const deliver = cb as (frame: VizFrame) => void;
        listen<VizBatch>('player:viz', ({ payload }) => {
          for (const frame of payload) {
            if (dead) break;
            deliver(frame);
          }
        }).then((u) => { if (dead) u(); else un = u; });
        return () => { dead = true; un?.(); };
      }
      if (event === 'player:state') {
        // the id list is left out while unchanged (see `inflateState`); without our copy → ask for the whole state
        const deliver = cb as (p: PlayerState) => void;
        listen<WireState>('player:state', (e) => {
          const s = inflateState(e.payload);
          if (s) deliver(s);
          else void call<WireState>('get_player_state').then((f) => { const x = inflateState(f); if (x && !dead) deliver(x); }, (err) => console.warn('get_player_state failed', err));
        }).then((u) => { if (dead) u(); else un = u; });
        return () => { dead = true; un?.(); };
      }
      listen<BackendEvents[typeof event]>(event, (e) => cb(e.payload)).then((u) => { if (dead) u(); else un = u; });
      return () => { dead = true; un?.(); };
    },
  };
}
