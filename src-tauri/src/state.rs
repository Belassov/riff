//! App state: the Library + Player pair, event fan-out to the UI, and session persistence (audio.json).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Mutex, RwLock};
use riff_core::{AudioSettings, AutoEqCurve, AutoEqMode, AutoEqSettings, EqState, LibraryPatch, PlayerState, ScanPhase, ScanProgress, TrackId};
use riff_engine::{Player, PlayerEvent, PlayerOptions, TrackResolver, TrackSource};
use riff_library::{AutoEqPick, Library, RootWatcher};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// Persisted audio/session state (data/audio.json).
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AudioFile {
    pub audio: AudioSettings,
    pub eq: EqState,
    pub player: Option<PlayerState>,
    /// Headphone correction (profile, on/off, strength).
    pub headphones: riff_core::HeadphoneSettings,
}

pub struct AppState {
    pub lib: Arc<Library>,
    pub player: Player,
    pub app: AppHandle,
    pub watcher: Mutex<Option<RootWatcher>>,
    pub scanning: AtomicBool,
    /// Last state seen from the engine (for SMTC/tray diffing + session save).
    pub last: Mutex<PlayerState>,
    pub dirty: AtomicBool,
    /// Last session bytes written (audio.json is only rewritten when they change).
    last_saved: Mutex<Vec<u8>>,
    /// Serialized snapshot for `get_library`, keyed by `Library::generation()`.
    snap_json: Mutex<Option<(u64, Arc<String>)>>,
    pub analyzer: crate::analyze::Analyzer,
    pub headphones: crate::headphones::Headphones,
    /// Auto-EQ mode + strength (persisted in the library settings, key `auto_eq`).
    pub auto_eq: Arc<RwLock<AutoEqSettings>>,
    #[cfg(windows)]
    pub smtc: Mutex<Option<crate::os::smtc::Smtc>>,
}

struct Resolver(Arc<Library>, Arc<RwLock<AutoEqSettings>>);

/// Library curve → engine curve. The engine scales every auto-EQ by the strength setting; user
/// curves (album/track overrides) are meant to play as set, so they are pre-divided by it.
fn engine_auto_eq(pick: AutoEqPick, strength: f32) -> riff_engine::AutoEq {
    let (c, k): (AutoEqCurve, f32) = match pick {
        AutoEqPick::Auto(c) => (c, 1.0),
        AutoEqPick::User(c) => (c, if strength > 0.01 { 1.0 / strength } else { 1.0 }),
    };
    riff_engine::AutoEq {
        bands_db: std::array::from_fn(|i| c.bands_db.get(i).copied().unwrap_or(0.0) * k),
        preamp_db: c.preamp_db * k,
    }
}

impl TrackResolver for Resolver {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        if id < 0 {
            return riff_spotify::get()?.source(id); // negative ids = Spotify tracks
        }
        let src = self.0.resolve_source(id).ok().flatten()?;
        let album_id = self.0.track(id).ok().flatten().map(|t| t.album_id);
        // always filled (cheap, in-memory); the engine applies it only in mode «по альбомам»
        let auto_eq = self.0.auto_eq_for(id, album_id.filter(|a| *a > 0)).map(|p| engine_auto_eq(p, self.1.read().strength));
        Some(TrackSource {
            path: src.path,
            cue_start: src.cue_start,
            cue_end: src.cue_end,
            rg_track_gain: src.rg_track_gain,
            rg_album_gain: src.rg_album_gain,
            rg_track_peak: src.rg_track_peak,
            rg_album_peak: src.rg_album_peak,
            duration: src.duration,
            album_id,
            auto_eq,
        })
    }
}

fn load_auto_eq_settings(lib: &Library) -> AutoEqSettings {
    lib.get_setting("auto_eq").ok().flatten().and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default()
}

/// Mode «по альбомам» → the engine applies `TrackSource.auto_eq` at `strength`; otherwise bypassed.
fn apply_auto_eq(player: &Player, s: &AutoEqSettings) {
    player.set_auto_eq_strength(s.strength);
    player.set_auto_eq_enabled(s.mode == AutoEqMode::Album);
}

pub fn audio_file_path() -> PathBuf {
    riff_core::paths::audio_state_file()
}

pub fn load_audio_file() -> AudioFile {
    std::fs::read(audio_file_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

impl AppState {
    pub fn new(app: AppHandle) -> anyhow::Result<Arc<Self>> {
        riff_core::paths::ensure_data_dir()?;
        let lib = Arc::new(Library::open_default()?);
        let saved = load_audio_file();

        // The engine calls the sink from its threads; we forward to the UI and side systems.
        let cell: Arc<Mutex<Option<std::sync::Weak<AppState>>>> = Arc::new(Mutex::new(None));
        let cell2 = cell.clone();
        let app2 = app.clone();
        let sink: riff_engine::EventSink = Arc::new(move |ev: PlayerEvent| {
            let me = cell2.lock().as_ref().and_then(|w| w.upgrade());
            match ev {
                PlayerEvent::StateChanged(s) => {
                    let _ = app2.emit("player:state", &s);
                    if let Some(me) = me {
                        me.on_state(&s);
                    }
                }
                PlayerEvent::Viz(f) => {
                    let _ = app2.emit("player:viz", &f);
                }
                PlayerEvent::TrackStarted(id) => {
                    if let Some(me) = me {
                        me.on_track_started(id);
                    }
                }
                PlayerEvent::Error(e) => log::warn!("engine: {e}"),
            }
        });

        let auto_eq = Arc::new(RwLock::new(load_auto_eq_settings(&lib)));
        let player = Player::new(
            Arc::new(Resolver(lib.clone(), auto_eq.clone())),
            sink,
            // RIFF_AUDIO=null / test mode → Null output (no device), otherwise WASAPI
            PlayerOptions { backend: crate::testmode::output_backend(), eq: saved.eq.clone(), audio: saved.audio.clone() },
        );
        let headphones = crate::headphones::Headphones::new(saved.headphones.clone());
        headphones.apply(&player);
        apply_auto_eq(&player, &auto_eq.read());
        if let Some(ps) = saved.player {
            // Always come back paused; drop ids that no longer exist.
            // (negative ids = non-library sources, e.g. Spotify: kept as they are)
            if let Some(ps) = sanitize_session(ps, |id| id < 0 || lib.track(id).ok().flatten().is_some_and(|t| !t.missing)) {
                player.restore(ps);
            }
        }

        let state = Arc::new(Self {
            lib,
            player,
            app,
            watcher: Mutex::new(None),
            scanning: AtomicBool::new(false),
            last: Mutex::new(PlayerState::default()),
            dirty: AtomicBool::new(false),
            last_saved: Mutex::new(Vec::new()),
            snap_json: Mutex::new(None),
            analyzer: Default::default(),
            headphones,
            auto_eq,
            #[cfg(windows)]
            smtc: Mutex::new(None),
        });
        *cell.lock() = Some(Arc::downgrade(&state));
        state.spawn_saver();
        Ok(state)
    }

    fn on_state(self: &Arc<Self>, s: &PlayerState) {
        let prev_track = {
            let mut last = self.last.lock();
            let p = last.track_id;
            *last = s.clone();
            p
        };
        self.dirty.store(true, Ordering::Relaxed);
        #[cfg(windows)]
        crate::media::sync_smtc(self, s, prev_track != s.track_id);
        #[cfg(not(windows))]
        let _ = prev_track;
    }

    /// Called on the engine thread → keep it short: the DB write may wait for a scan
    /// transaction, so it runs on its own thread; then the UI gets the one changed track.
    fn on_track_started(&self, id: TrackId) {
        if id < 0 {
            if let Some(sp) = riff_spotify::get() {
                sp.record_play(id); // Spotify track (play stats live in data/spotify/tracks.json)
            }
            return; // not a library track
        }
        let lib = self.lib.clone();
        let app = self.app.clone();
        std::thread::spawn(move || {
            if let Err(e) = lib.record_play(id) {
                log::warn!("record_play {id}: {e:#}");
                return;
            }
            if let Ok(Some(t)) = lib.track(id) {
                let _ = app.emit("library:patch", &LibraryPatch { tracks: vec![t] });
            }
        });
    }

    /// `library:patch` for a few tracks (♥, play counts) — no full snapshot.
    pub fn emit_patch(&self, ids: &[TrackId]) {
        let tracks: Vec<_> = ids.iter().filter_map(|id| self.lib.track(*id).ok().flatten()).collect();
        if !tracks.is_empty() {
            let _ = self.app.emit("library:patch", &LibraryPatch { tracks });
        }
    }

    /// Snapshot serialized once per library version (2.7 MB for 4.4k tracks): `get_library`
    /// hands the string to the IPC layer as-is instead of re-serializing on every call.
    pub fn snapshot_json(&self) -> anyhow::Result<Arc<String>> {
        loop {
            let gen = self.lib.generation();
            if let Some((g, j)) = self.snap_json.lock().as_ref() {
                if *g == gen {
                    return Ok(j.clone());
                }
            }
            let snap = self.lib.snapshot()?;
            let json = Arc::new(serde_json::to_string(&*snap)?);
            // a change landed while serializing → these bytes may be stale; go again
            if self.lib.generation() == gen {
                *self.snap_json.lock() = Some((gen, json.clone()));
                return Ok(json);
            }
        }
    }

    /// Persist session every few seconds when something changed (crash-safe), plus on exit.
    fn spawn_saver(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        std::thread::Builder::new()
            .name("riff-session-saver".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_secs(3));
                let Some(me) = weak.upgrade() else { break };
                if me.dirty.swap(false, Ordering::Relaxed) {
                    me.save_session();
                }
            })
            .ok();
    }

    /// Write audio.json (compact; skipped when the bytes did not change).
    pub fn save_session(&self) {
        let file = AudioFile {
            audio: self.player.audio_settings(),
            eq: self.player.eq(),
            player: Some(self.player.state()),
            headphones: self.headphones.settings(),
        };
        let Ok(bytes) = serde_json::to_vec(&file) else { return };
        let mut last = self.last_saved.lock();
        if *last == bytes {
            return;
        }
        match crate::window::write_atomic(&audio_file_path(), &bytes) {
            Ok(()) => *last = bytes,
            Err(e) => log::warn!("save session: {e}"),
        }
    }

    /// Auto-EQ mode/strength from the UI: persist + apply live.
    pub fn set_auto_eq_settings(&self, mut s: AutoEqSettings) -> anyhow::Result<()> {
        s.strength = if s.strength.is_finite() { s.strength.clamp(0.0, 1.0) } else { 0.6 };
        if *self.auto_eq.read() == s {
            return Ok(());
        }
        *self.auto_eq.write() = s;
        apply_auto_eq(&self.player, &s);
        self.lib.set_setting("auto_eq", Some(&serde_json::to_string(&s)?))
    }

    /// Structural library change → tiny `library:invalidated`; the UI pulls `get_library` over
    /// IPC (src/api/tauri.ts) instead of receiving a multi-MB event payload that is eval'd as JS.
    pub fn emit_library(&self) {
        let _ = self.app.emit("library:invalidated", ());
    }

    pub fn emit_playlists(&self) {
        if let Ok(p) = self.lib.playlists() {
            let _ = self.app.emit("playlists:changed", &p);
        }
    }

    /// Background rescan with throttled progress events. No-op if one is already running.
    pub fn spawn_rescan(self: &Arc<Self>, full: bool) {
        if self.scanning.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        std::thread::Builder::new()
            .name("riff-scan".into())
            .spawn(move || {
                let last = Mutex::new(std::time::Instant::now() - Duration::from_secs(1));
                let app = me.app.clone();
                let progress = |p: ScanProgress| {
                    let mut l = last.lock();
                    if p.phase == ScanPhase::Done || l.elapsed() > Duration::from_millis(100) {
                        *l = std::time::Instant::now();
                        let _ = app.emit("library:scan", &p);
                    }
                };
                match me.lib.rescan(full, progress) {
                    // An unchanged startup rescan must not make the UI re-apply 4k tracks.
                    Ok(rep) if rep.changed() || full => {
                        me.emit_library();
                        me.emit_playlists();
                    }
                    Ok(_) => {}
                    Err(e) => log::warn!("scan failed: {e:#}"),
                }
                let _ = app.emit("library:scan", &ScanProgress { phase: ScanPhase::Done, ..Default::default() });
                me.scanning.store(false, Ordering::SeqCst);
                if let Err(e) = me.lib.prune_cover_cache() {
                    log::warn!("cover cache prune: {e:#}");
                }
                // test mode: no automatic analysis unless RIFF_TEST_ANALYZE=1
                if crate::testmode::analyze() {
                    me.kick_analyzer();
                }
            })
            .ok();
    }

    /// (Re)start the folder watcher for the current roots.
    pub fn restart_watcher(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let w = self.lib.watch(move |res| match (weak.upgrade(), res) {
            (Some(me), Ok(rep)) if rep.changed() => {
                me.emit_library();
                me.emit_playlists(); // deleted tracks drop out of playlists
                me.kick_analyzer();
            }
            (_, Err(e)) => log::warn!("watch rescan: {e:#}"),
            _ => {}
        });
        match w {
            Ok(w) => *self.watcher.lock() = Some(w),
            Err(e) => log::warn!("watcher: {e:#}"),
        }
    }

    /// First run convenience: import the old F2K player's playlists/covers once, if it exists
    /// (`RIFF_F2K_DIR` overrides the default location). Own thread — never blocks startup.
    pub fn first_run_imports(self: &Arc<Self>) {
        if self.lib.get_setting("f2k_imported").ok().flatten().is_some() {
            return;
        }
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("riff-f2k-import".into()).spawn(move || {
            let f2k = std::env::var_os("RIFF_F2K_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(r"C:\VibePrograms\F2K Custom"));
            if !f2k.is_dir() {
                log::info!("f2k import: {} not found, skipped", f2k.display());
                return;
            }
            let t = std::time::Instant::now();
            match me.lib.import_f2k(&f2k) {
                Ok(r) if !r.skipped => {
                    log::info!(
                        "f2k import: {} playlists ({}/{} entries), {} album + {} artist covers in {} ms",
                        r.playlists.len(),
                        r.matched_total,
                        r.entries_total,
                        r.album_covers,
                        r.artist_covers,
                        t.elapsed().as_millis()
                    );
                    me.emit_library();
                    me.emit_playlists();
                }
                Ok(_) => {}
                Err(e) => log::warn!("f2k import from {}: {e:#}", f2k.display()),
            }
        });
        if let Err(e) = spawned {
            log::warn!("f2k import thread: {e}");
        }
    }
}

/// Restored session: always paused; ids that no longer exist are dropped from the queue and the
/// context (index re-pointed at the same track, or the nearest surviving one). `None` = nothing
/// playable left.
pub fn sanitize_session(mut ps: PlayerState, exists: impl Fn(TrackId) -> bool) -> Option<PlayerState> {
    if ps.status == riff_core::PlaybackStatus::Playing {
        ps.status = riff_core::PlaybackStatus::Paused;
    }
    ps.queue.retain(|id| exists(*id));
    if let Some(ctx) = ps.context.as_mut() {
        let cur = ctx.track_ids.get(ctx.index).copied();
        let before = ctx.track_ids[..ctx.index.min(ctx.track_ids.len())].iter().filter(|id| exists(**id)).count();
        ctx.track_ids.retain(|id| exists(*id));
        ctx.index = match cur {
            Some(c) if exists(c) => ctx.track_ids.iter().position(|id| *id == c).unwrap_or(0),
            _ => before.min(ctx.track_ids.len().saturating_sub(1)),
        };
    }
    if ps.context.as_ref().is_some_and(|c| c.track_ids.is_empty()) {
        ps.context = None;
    }
    if !ps.track_id.is_some_and(&exists) {
        // current track gone: the context's track at the same position, from the start
        ps.track_id = ps.context.as_ref().and_then(|c| c.track_ids.get(c.index).copied());
        ps.position = 0.0;
        if ps.track_id.is_none() {
            ps.status = riff_core::PlaybackStatus::Stopped;
        }
    }
    (ps.track_id.is_some() || !ps.queue.is_empty()).then_some(ps)
}

#[cfg(test)]
mod tests {
    use super::*;
    use riff_core::{PlayContext, PlaybackStatus};

    fn ps(ids: &[TrackId], index: usize, cur: TrackId) -> PlayerState {
        PlayerState {
            status: PlaybackStatus::Playing,
            track_id: Some(cur),
            position: 42.0,
            queue: vec![9, 100],
            context: Some(PlayContext { source_id: "p".into(), source_name: "P".into(), track_ids: ids.to_vec(), index }),
            ..Default::default()
        }
    }

    #[test]
    fn session_restore_drops_removed_tracks() {
        let exists = |id: TrackId| id != 2 && id != 100;
        let s = sanitize_session(ps(&[1, 2, 3, 4], 2, 3), exists).unwrap();
        assert_eq!(s.status, PlaybackStatus::Paused);
        assert_eq!(s.context.as_ref().unwrap().track_ids, vec![1, 3, 4]);
        assert_eq!(s.context.as_ref().unwrap().index, 1);
        assert_eq!(s.queue, vec![9]);
        assert_eq!(s.position, 42.0);
        // current track removed → same position in the context, from the start
        let s = sanitize_session(ps(&[1, 2, 3], 1, 2), exists).unwrap();
        assert_eq!(s.track_id, Some(3));
        assert_eq!(s.position, 0.0);
        assert_eq!(s.context.unwrap().index, 1);
        // nothing left
        let mut p = ps(&[2], 0, 2);
        p.queue.clear();
        assert!(sanitize_session(p, exists).is_none());
    }
}
