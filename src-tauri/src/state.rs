//! App state: the Library + Player pair, event fan-out to the UI, and session persistence (audio.json).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use riff_core::{AudioSettings, EqState, LibrarySnapshot, PlayerState, ScanPhase, ScanProgress, TrackId};
use riff_engine::{Player, PlayerEvent, PlayerOptions, TrackResolver, TrackSource};
use riff_library::{Library, RootWatcher};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// Persisted audio/session state (data/audio.json).
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AudioFile {
    pub audio: AudioSettings,
    pub eq: EqState,
    pub player: Option<PlayerState>,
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
    #[cfg(windows)]
    pub smtc: Mutex<Option<crate::os::smtc::Smtc>>,
}

/// Serializes an `Arc<LibrarySnapshot>` without cloning ~5k tracks.
#[derive(Clone)]
pub struct SnapRef(pub Arc<LibrarySnapshot>);
impl Serialize for SnapRef {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(s)
    }
}

struct Resolver(Arc<Library>);
impl TrackResolver for Resolver {
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        let src = self.0.resolve_source(id).ok().flatten()?;
        let album_id = self.0.track(id).ok().flatten().map(|t| t.album_id);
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
        })
    }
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
                        let _ = me.lib.record_play(id);
                    }
                }
                PlayerEvent::Error(e) => log::warn!("engine: {e}"),
            }
        });

        let player = Player::new(
            Arc::new(Resolver(lib.clone())),
            sink,
            PlayerOptions { backend: Default::default(), eq: saved.eq.clone(), audio: saved.audio.clone() },
        );
        if let Some(mut ps) = saved.player {
            // Only restore if the track still exists; always come back paused.
            if ps.track_id.and_then(|id| lib.track(id).ok().flatten()).is_some() {
                if ps.status == riff_core::PlaybackStatus::Playing {
                    ps.status = riff_core::PlaybackStatus::Paused;
                }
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
            #[cfg(windows)]
            smtc: Mutex::new(None),
        });
        *cell.lock() = Some(Arc::downgrade(&state));
        state.spawn_saver();
        Ok(state)
    }

    fn on_state(&self, s: &PlayerState) {
        let prev_track = {
            let mut last = self.last.lock();
            let p = last.track_id;
            *last = s.clone();
            p
        };
        self.dirty.store(true, Ordering::Relaxed);
        #[cfg(windows)]
        if let Some(smtc) = self.smtc.lock().as_ref() {
            crate::media::sync_smtc(self, smtc, s, prev_track != s.track_id);
        }
        #[cfg(not(windows))]
        let _ = prev_track;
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

    pub fn save_session(&self) {
        let file = AudioFile { audio: self.player.audio_settings(), eq: self.player.eq(), player: Some(self.player.state()) };
        if let Ok(bytes) = serde_json::to_vec_pretty(&file) {
            let _ = crate::window::write_atomic(&audio_file_path(), &bytes);
        }
    }

    pub fn emit_library(&self) {
        if let Ok(s) = self.lib.snapshot() {
            let _ = self.app.emit("library:changed", SnapRef(s));
        }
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
                    Ok(_) => {
                        me.emit_library();
                        me.emit_playlists();
                    }
                    Err(e) => log::warn!("scan failed: {e:#}"),
                }
                let _ = app.emit("library:scan", &ScanProgress { phase: ScanPhase::Done, ..Default::default() });
                me.scanning.store(false, Ordering::SeqCst);
            })
            .ok();
    }

    /// (Re)start the folder watcher for the current roots.
    pub fn restart_watcher(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let w = self.lib.watch(move |res| {
            if let (Some(me), Ok(_)) = (weak.upgrade(), res) {
                me.emit_library();
            }
        });
        match w {
            Ok(w) => *self.watcher.lock() = Some(w),
            Err(e) => log::warn!("watcher: {e:#}"),
        }
    }

    /// First run conveniences: import the old F2K player's playlists/covers once if it exists next door.
    pub fn first_run_imports(self: &Arc<Self>) {
        let me = self.clone();
        std::thread::spawn(move || {
            let f2k = PathBuf::from(r"C:\VibePrograms\F2K Custom");
            if f2k.exists() && me.lib.get_setting("f2k_imported").ok().flatten().is_none() {
                match me.lib.import_f2k(&f2k) {
                    Ok(_) => {
                        me.emit_library();
                        me.emit_playlists();
                    }
                    Err(e) => log::warn!("f2k import: {e:#}"),
                }
            }
        });
    }
}
