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

/// The current engine handle. Derefs to [`Player`], so `st.player.play()` / `st.player.clone()`
/// work as before — but never keep a clone around (closures, structs): after an engine restart
/// (`AppState::restart_engine`, recover.rs) a stored clone would still talk to the dead engine.
/// Go through `AppState` every time.
pub struct PlayerCell(RwLock<&'static Player>);

impl PlayerCell {
    fn new(p: Player) -> Self {
        let p: &'static Player = Box::leak(Box::new(p));
        Self(RwLock::new(p))
    }

    /// Swap in a new engine. The old handle is leaked on purpose: references handed out earlier
    /// stay valid, and it only happens after an engine crash (a few hundred bytes each time).
    fn replace(&self, p: Player) {
        let p: &'static Player = Box::leak(Box::new(p));
        *self.0.write() = p;
    }
}

impl std::ops::Deref for PlayerCell {
    type Target = Player;
    fn deref(&self) -> &Player {
        *self.0.read()
    }
}

pub struct AppState {
    pub lib: Arc<Library>,
    pub player: PlayerCell,
    /// Engine event sink (kept to build a new `Player` after an engine crash).
    sink: riff_engine::EventSink,
    /// Generation of the current engine; events of older engines are dropped (`gated_sink`).
    engine_gen: Arc<std::sync::atomic::AtomicU64>,
    /// One engine restart at a time.
    restart_lock: Mutex<()>,
    pub app: AppHandle,
    pub watcher: Mutex<Option<RootWatcher>>,
    pub scanning: AtomicBool,
    /// The app is exiting (lifecycle.rs `shutdown`): background passes stop at the next step and
    /// nothing new is started.
    pub shutting_down: AtomicBool,
    session_frozen: AtomicBool,
    /// A rescan asked for while one was running: 0 = none, 1 = incremental, 2 = full.
    rescan_wanted: std::sync::atomic::AtomicU8,
    /// `(walk errors, read errors)` of the last scan that was reported to the UI.
    scan_issues: std::sync::atomic::AtomicU64,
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

/// Library curve → engine curve. Automatic curves are scaled by the engine's strength setting;
/// user overrides (`AutoEqPick::User`) set `fixed: true` so they apply as authored even at strength 0.
fn engine_auto_eq(pick: AutoEqPick, _strength: f32) -> riff_engine::AutoEq {
    let (c, fixed): (AutoEqCurve, bool) = match pick {
        AutoEqPick::Auto(c) => (c, false),
        AutoEqPick::User(c) => (c, true),
    };
    riff_engine::AutoEq {
        bands_db: std::array::from_fn(|i| c.bands_db.get(i).copied().unwrap_or(0.0)),
        preamp_db: c.preamp_db,
        fixed,
    }
}

impl TrackResolver for Resolver {
    /// Runs on the engine thread: a panic in here (library, Spotify) is contained and the track
    /// simply counts as unplayable (the engine guards its side of the call as well).
    fn resolve(&self, id: TrackId) -> Option<TrackSource> {
        crate::recover::contain("track resolver", || self.resolve_inner(id)).flatten()
    }

    /// Artist / album / recency for smart + album shuffle (listening.rs).
    fn shuffle_hints(&self, ids: &[TrackId]) -> Option<Vec<riff_engine::ShuffleHint>> {
        crate::recover::contain("shuffle hints", || crate::listening::shuffle_hints(&self.0, ids)).flatten()
    }
}

impl Resolver {
    fn resolve_inner(&self, id: TrackId) -> Option<TrackSource> {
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

/// The sink for the engine of the generation current *now*: once `gen` moves on (engine restart),
/// whatever the replaced engine still emits is dropped. The handler runs on the engine's own
/// threads, so a panic in glue code (history, SMTC, Discord, taskbar …) is contained here — a
/// bug in a side system must never stop the audio.
fn gated_sink(base: riff_engine::EventSink, gen: &Arc<std::sync::atomic::AtomicU64>) -> riff_engine::EventSink {
    let (gen, mine) = (gen.clone(), gen.load(Ordering::SeqCst));
    Arc::new(move |ev| {
        if gen.load(Ordering::SeqCst) == mine {
            crate::recover::contain("engine event handler", || base(ev));
        }
    })
}

/// Did anything the system media controls show change: status, track, duration, or a position
/// jump (seek)? Volume ticks, queue edits and the like leave the timeline where it was.
fn transport_changed(prev: &PlayerState, s: &PlayerState) -> bool {
    // (`loading`: the track is selected and "playing", but nothing is audible and the position
    // stands still until the source is open — the media controls show that as «changing»)
    if prev.status != s.status || prev.track_id != s.track_id || prev.loading != s.loading || (prev.duration - s.duration).abs() > 0.01 {
        return true;
    }
    let expected = if prev.status == riff_core::PlaybackStatus::Playing && !prev.loading {
        prev.position + (s.position_at - prev.position_at) as f64 / 1000.0
    } else {
        prev.position
    };
    (expected - s.position).abs() > 1.0
}

/// A new engine with everything applied: EQ, audio settings, headphone correction, Auto-EQ, and
/// the session (`restore`: always paused; ids that no longer exist are dropped). Used at startup
/// and for an engine restart after a crash.
fn build_player(
    lib: &Arc<Library>,
    auto_eq: &Arc<RwLock<AutoEqSettings>>,
    sink: riff_engine::EventSink,
    headphones: &crate::headphones::Headphones,
    eq: EqState,
    audio: AudioSettings,
    session: Option<PlayerState>,
) -> Player {
    let player = Player::new(
        Arc::new(Resolver(lib.clone(), auto_eq.clone())),
        sink,
        // RIFF_AUDIO=null / test mode → Null output (no device), otherwise WASAPI
        PlayerOptions { backend: crate::testmode::output_backend(), eq, audio },
    );
    headphones.apply(&player);
    apply_auto_eq(&player, &auto_eq.read());
    if let Some(ps) = session {
        // (negative ids = non-library sources, e.g. Spotify: kept as they are)
        // in the library and its file is there (`with_track`: no `Track` clone per lookup)
        let exists = |id: TrackId| id < 0 || lib.with_track(id, |t| !t.missing).ok().flatten().unwrap_or(false);
        let (volume, muted, shuffle, repeat) = (ps.volume, ps.muted, ps.shuffle, ps.repeat);
        match sanitize_session(ps, exists) {
            Some(ps) => player.restore(ps),
            // nothing playable is left of the session — the volume and the modes are still the user's
            // (an engine restart, or a start after the library was emptied, must not jump to 80 %)
            None => {
                player.set_volume(volume);
                player.set_muted(muted);
                player.set_shuffle(shuffle);
                player.set_repeat(repeat);
            }
        }
    }
    player
}

pub fn audio_file_path() -> PathBuf {
    riff_core::paths::audio_state_file()
}

/// audio.json, tolerantly (persist.rs): a truncated / zero-filled file falls back to `audio.json.bak`
/// (the bad file is kept as `audio.json.corrupt-<ts>`), and each of the four sections — audio
/// settings, EQ, session, headphones — is read on its own, field by field: one value that does
/// not fit costs that value, not the output device, the EQ and the queue along with it.
pub fn load_audio_file_from(path: &std::path::Path) -> AudioFile {
    use riff_core::lenient::section;
    let (v, src) = crate::persist::read_json(path);
    let Some(v) = v else { return AudioFile::default() };
    let Some(obj) = v.as_object() else {
        crate::persist::report_dropped(path, src, &[".".to_string()]);
        return AudioFile::default();
    };
    let mut dropped = Vec::new();
    let mut eq: EqState = section(obj, "eq", &mut dropped).unwrap_or_default();
    if eq.bands.len() != 10 {
        eq.bands.resize(10, 0.0); // the engine and the UI both expect exactly 10 bands
    }
    let file = AudioFile {
        audio: section(obj, "audio", &mut dropped).unwrap_or_default(),
        eq,
        player: section(obj, "player", &mut dropped),
        headphones: section(obj, "headphones", &mut dropped).unwrap_or_default(),
    };
    crate::persist::report_dropped(path, src, &dropped);
    file
}

pub fn load_audio_file() -> AudioFile {
    load_audio_file_from(&audio_file_path())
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
                    let _ = app2.emit("player:state", crate::wire::event(&s)); // id list only when it changed
                    if let Some(me) = me {
                        me.on_state(&s);
                    }
                }
                PlayerEvent::Viz(frames) => {
                    let _ = app2.emit("player:viz", &frames);
                }
                PlayerEvent::TrackStarted(id) => {
                    crate::listening::note_played(id); // seeds for auto-continue
                    if let Some(me) = me {
                        me.on_track_started(id);
                    }
                }
                // «Автопродолжение похожими»: the context ran out → append similar tracks
                PlayerEvent::ContextEnding { token } => {
                    if let Some(me) = me {
                        me.on_context_ending(token);
                    }
                }
                PlayerEvent::DevicesChanged => {
                    let _ = app2.emit("audio:devices", ());
                }
                PlayerEvent::Error(e) => log::warn!("engine: {e}"),
            }
        });

        let auto_eq = Arc::new(RwLock::new(load_auto_eq_settings(&lib)));
        let headphones = crate::headphones::Headphones::new(saved.headphones.clone());
        let engine_gen = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let player = build_player(&lib, &auto_eq, gated_sink(sink.clone(), &engine_gen), &headphones, saved.eq.clone(), saved.audio.clone(), saved.player);

        let state = Arc::new(Self {
            lib,
            player: PlayerCell::new(player),
            sink,
            engine_gen,
            restart_lock: Mutex::new(()),
            app,
            watcher: Mutex::new(None),
            scanning: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            session_frozen: AtomicBool::new(false),
            rescan_wanted: std::sync::atomic::AtomicU8::new(0),
            scan_issues: std::sync::atomic::AtomicU64::new(0),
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
        let (prev_track, moved) = {
            let mut last = self.last.lock();
            let p = last.track_id;
            let moved = transport_changed(&last, s);
            *last = s.clone();
            (p, moved)
        };
        self.dirty.store(true, Ordering::Relaxed);
        crate::history::on_state(self, s); // listened-time tracking → `plays` rows
        crate::sleep::on_state(self, s); // «stop after current album» tracker
        // SMTC = two cross-process calls: only when status / track / timeline really moved, not
        // for every volume tick or queue edit (this runs on the engine thread)
        #[cfg(windows)]
        if moved {
            crate::media::sync_smtc(self, s, prev_track != s.track_id);
        }
        #[cfg(not(windows))]
        let _ = moved;
        // taskbar progress/buttons, tray tooltip, track toast, Discord (cheap: only posts work)
        crate::system::on_player_state(self, s, prev_track != s.track_id);
    }

    /// The engine died (recover.rs watchdog): show the truth — nothing is playing — and say why.
    /// The session (track, position, queue) stays, so a restart continues where it stopped.
    pub fn on_engine_died(self: &Arc<Self>) {
        let mut s = self.last.lock().clone();
        if s.status == riff_core::PlaybackStatus::Playing {
            let now = riff_core::now_ms();
            s.position += ((now - s.position_at).max(0) as f64 / 1000.0).min(3600.0);
            if s.duration > 0.0 {
                s.position = s.position.min(s.duration);
            }
            s.position_at = now;
            s.status = riff_core::PlaybackStatus::Paused;
        }
        s.last_error = Some(riff_core::i18n::tr("engine.stopped", "The audio engine has stopped"));
        let _ = self.app.emit("player:state", crate::wire::event(&s));
        self.on_state(&s); // also marks the session dirty → saved (from `last`, see save_session)
    }

    /// New engine, same settings and session (paused). Called by `restart_engine` (recover.rs).
    pub fn restart_engine(self: &Arc<Self>) {
        let _g = self.restart_lock.lock();
        let old: &Player = &self.player;
        let (eq, audio) = (old.eq(), old.audio_settings());
        let mut session = self.last.lock().clone();
        session.last_error = None;
        // From here on the old engine's events are ignored (`gated_sink`). Whatever is left of it
        // must let go of the output device before the new one opens it (a no-op when it is dead).
        self.engine_gen.fetch_add(1, Ordering::SeqCst);
        old.shutdown();
        let sink = gated_sink(self.sink.clone(), &self.engine_gen);
        let player = build_player(&self.lib, &self.auto_eq, sink, &self.headphones, eq, audio, Some(session));
        self.player.replace(player);
        log::info!("audio engine restarted");
        crate::recover::engine_restarted(&self.app);
    }

    /// Called on the engine thread → keep it short. A play count is NOT bumped here — neither a
    /// library track's nor a Spotify track's: it goes up when the play has passed the scrobble
    /// rule (history.rs `count_play` / `count_spotify_play`), so skipping through tracks does
    /// not mark them as played.
    fn on_track_started(&self, id: TrackId) {
        crate::history::on_track_started(self, id); // a new play begins (history.rs)
    }

    /// `library:patch` for a few tracks (♥, play counts) — no full snapshot.
    pub fn emit_patch(&self, ids: &[TrackId]) {
        let tracks: Vec<_> = ids.iter().filter_map(|id| self.lib.track(*id).ok().flatten()).collect();
        if !tracks.is_empty() {
            let _ = self.app.emit("library:patch", &LibraryPatch { tracks });
        }
    }

    /// Compact snapshot serialized once per library version and served directly over IPC.
    pub fn snapshot_json(&self) -> anyhow::Result<Arc<String>> {
        loop {
            let gen = self.lib.generation();
            if let Some((g, j)) = self.snap_json.lock().as_ref() {
                if *g == gen {
                    return Ok(j.clone());
                }
            }
            let snap = self.lib.snapshot()?;
            let json = Arc::new(serde_json::to_string(&snap.compact())?);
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
                // a panic in one save must not end session saving for the rest of the run
                crate::recover::contain("session saver", || {
                    crate::recover::fault_point("saver");
                    if me.dirty.swap(false, Ordering::Relaxed) {
                        me.save_session();
                    }
                });
            })
            .ok();
    }

    /// Write audio.json (compact; skipped when the bytes did not change). The lock is taken
    /// before the state is read, so two callers (saver thread, exit) cannot write an older
    /// state over a newer one.
    pub fn save_session(&self) {
        let mut last = self.last_saved.lock();
        if self.session_frozen.load(Ordering::SeqCst) {
            return; // exit in progress: the final session is on disk (lifecycle.rs `shutdown`)
        }
        let mut player = if self.player.is_alive() {
            self.player.state()
        } else {
            // dead engine: its view still says "playing"; `last` holds what `on_engine_died` set
            let mut s = self.last.lock().clone();
            s.last_error = None;
            s
        };
        // Row handles belong to the running engine. Restore derives fresh handles from queue.
        player.queue_keys.clear();
        let file = AudioFile { audio: self.player.audio_settings(), eq: self.player.eq(), player: Some(player), headphones: self.headphones.settings() };
        let Ok(bytes) = serde_json::to_vec(&file) else { return };
        if *last == bytes {
            return;
        }
        match crate::persist::write_settings(&audio_file_path(), &bytes) {
            Ok(()) => *last = bytes,
            Err(e) => log::warn!("save session: {e}"),
        }
    }

    /// Exit: nothing may overwrite the session saved a moment ago (the fade-out pause, a late
    /// saver tick). Takes the save lock, so a save in flight finishes first.
    pub fn freeze_session(&self) {
        let _saving = self.last_saved.lock();
        self.session_frozen.store(true, Ordering::SeqCst);
    }

    /// Auto-EQ mode/strength from the UI: persist + apply live.
    pub fn set_auto_eq_settings(&self, mut s: AutoEqSettings) -> anyhow::Result<()> {
        s.strength = if s.strength.is_finite() { s.strength.clamp(0.0, 1.0) } else { 0.6 };
        if *self.auto_eq.read() == s {
            return Ok(());
        }
        *self.auto_eq.write() = s;
        apply_auto_eq(&self.player, &s);
        // user curves are pre-divided by the strength (resolver) → re-resolve the playing track
        self.player.refresh_current_source();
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
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        if self.scanning.swap(true, Ordering::SeqCst) {
            // A scan is running (maybe one that was just cancelled because the roots changed):
            // run one more when it ends instead of dropping the request.
            self.rescan_wanted.fetch_max(if full { 2 } else { 1 }, Ordering::SeqCst);
            return;
        }
        let me = self.clone();
        let spawned = std::thread::Builder::new()
            .name("riff-scan".into())
            .spawn(move || {
                let app = me.app.clone();
                // Whatever happens below (a panic in a tag parser …): the flag is cleared and the
                // UI gets `Done` — otherwise every later rescan would be a silent no-op.
                let reset = {
                    let (me, app) = (me.clone(), app.clone());
                    crate::recover::OnDrop(move || {
                        let _ = app.emit("library:scan", &ScanProgress { phase: ScanPhase::Done, ..Default::default() });
                        me.scanning.store(false, Ordering::SeqCst);
                    })
                };
                let scanned = crate::recover::contain("library scan", || {
                    let last = Mutex::new(std::time::Instant::now() - Duration::from_secs(1));
                    let progress = |p: ScanProgress| {
                        let mut l = last.lock();
                        if p.phase == ScanPhase::Done || l.elapsed() > Duration::from_millis(100) {
                            *l = std::time::Instant::now();
                            let _ = app.emit("library:scan", &p);
                        }
                    };
                    crate::recover::fault_point("scan");
                    match me.lib.rescan(full, progress) {
                        Ok(rep) => {
                            me.note_scan_report(&rep);
                            // An unchanged startup rescan must not make the UI re-apply 4k tracks.
                            if rep.changed() || full {
                                me.emit_library();
                                me.emit_playlists();
                            }
                            true
                        }
                        // cancelled (roots changed, app exit): nothing was written
                        Err(e) if e.downcast_ref::<riff_library::ScanCancelled>().is_some() => {
                            log::info!("scan cancelled");
                            false
                        }
                        Err(e) => {
                            log::warn!("scan failed: {e:#}");
                            true
                        }
                    }
                });
                drop(reset);
                match scanned {
                    // the snapshot may be half-updated in the UI's eyes: let it pull a fresh one
                    None => me.emit_library(),
                    Some(true) => {
                        crate::recover::contain("cover cache prune", || {
                            if let Err(e) = me.lib.prune_cover_cache() {
                                log::warn!("cover cache prune: {e:#}");
                            }
                        });
                        // test mode: no automatic analysis unless RIFF_TEST_ANALYZE=1
                        if crate::testmode::analyze() {
                            me.kick_analyzer();
                        }
                    }
                    Some(false) => {}
                }
                // a rescan was asked for while this one ran (roots changed, F5 twice)
                match me.rescan_wanted.swap(0, Ordering::SeqCst) {
                    0 => {}
                    again => me.spawn_rescan(again == 2),
                }
            });
        if let Err(e) = spawned {
            log::warn!("scan thread: {e}");
            self.scanning.store(false, Ordering::SeqCst);
        }
    }

    /// After every scan: log what was held back, and tell the UI (event `library:scanIssues`, a
    /// toast) when folders or files could not be read — nothing was deleted for them, the next
    /// scan retries. Emitted once per distinct outcome, so a watcher rescan every few seconds over
    /// the same unreadable folder does not repeat the notice.
    fn note_scan_report(&self, rep: &riff_library::ScanReport) {
        if rep.retired + rep.walk_errors + rep.read_errors + rep.held > 0 {
            log::info!(
                "scan: {} folders/files unreadable, {} tag reads failed, {} files held (unreadable cue sheet), {} stale rows kept for playlists/stats",
                rep.walk_errors,
                rep.read_errors,
                rep.held,
                rep.retired
            );
        }
        let key = ((rep.walk_errors as u64) << 32) | (rep.read_errors as u64 & 0xffff_ffff);
        if self.scan_issues.swap(key, Ordering::SeqCst) != key && key != 0 {
            let _ = self.app.emit("library:scanIssues", riff_core::ScanIssues { walk_errors: rep.walk_errors as u32, read_errors: rep.read_errors as u32 });
        }
    }

    /// (Re)start the folder watcher for the current roots. Never in a test instance (testmode.rs):
    /// not at startup and not when a test changes the library folders — a watcher would keep the
    /// test's scratch folders open and rescan behind the test's back.
    pub fn restart_watcher(self: &Arc<Self>) {
        if crate::testmode::enabled() {
            return;
        }
        let weak = Arc::downgrade(self);
        let w = self.lib.watch(move |res| match (weak.upgrade(), res) {
            (Some(me), Ok(rep)) => {
                me.note_scan_report(&rep);
                if rep.changed() {
                    me.emit_library();
                    me.emit_playlists(); // deleted tracks drop out of playlists
                    me.kick_analyzer();
                }
            }
            (_, Err(e)) if e.downcast_ref::<riff_library::ScanCancelled>().is_some() => {}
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

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("riff-audiofile-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// audio.json exactly as Riff 0.1.0 wrote it: no `headphones` section, no shuffleMode /
    /// autoContinue / rgPreampNoTags — plus a section and a field from some future version.
    const OLD_AUDIO_JSON: &str = r#"{"audio":{"deviceId":"{0.0.0.00000000}.{6d1c}","mode":"exclusive","replayGain":"album","rgPreamp":-1.5,"rgPreventClip":true,"gapless":true,"crossfadeMs":0,"futureKnob":3},
      "eq":{"enabled":true,"preamp":-2.0,"bands":[3,2,1,0,0,0,0,1,2,3],"preset":"Rock"},
      "player":{"status":"playing","trackId":17,"position":93.2,"positionAt":1764300000000,"duration":241.0,"volume":0.42,"muted":false,"shuffle":true,"repeat":"all","stopAfterCurrent":false,"queue":[5,6],"context":{"sourceId":"pl-1","sourceName":"Mix","trackIds":[16,17,18],"index":1},"output":null,"lastError":null},
      "futureSection":{"x":1}}"#;

    #[test]
    fn audio_file_from_the_shipped_version_loads_completely() {
        let d = tmp("old");
        let p = d.join("audio.json");
        std::fs::write(&p, OLD_AUDIO_JSON).unwrap();
        let f = load_audio_file_from(&p);
        assert_eq!(f.audio.device_id.as_deref(), Some("{0.0.0.00000000}.{6d1c}"));
        assert_eq!((f.audio.mode, f.audio.rg_preamp), (riff_core::OutputMode::Exclusive, -1.5));
        assert_eq!((f.audio.shuffle_mode, f.audio.auto_continue), (riff_core::ShuffleMode::Random, false), "new fields default");
        assert_eq!((f.eq.enabled, f.eq.preset.as_str(), f.eq.bands[0], f.eq.bands.len()), (true, "Rock", 3.0, 10));
        let ps = f.player.unwrap();
        assert_eq!((ps.track_id, ps.volume, ps.shuffle, ps.repeat), (Some(17), 0.42, true, riff_core::RepeatMode::All));
        assert_eq!(ps.context.unwrap().track_ids, vec![16, 17, 18]);
        assert_eq!(f.headphones, riff_core::HeadphoneSettings::default());
        // nothing was wrong with the file: no copy, no backup games
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn one_bad_section_or_field_does_not_reset_the_rest() {
        let d = tmp("bad");
        let p = d.join("audio.json");
        // `replayGain` from a newer build, EQ with 3 bands, a session that is not an object
        std::fs::write(&p, r#"{"audio":{"mode":"exclusive","replayGain":"loudnorm","crossfadeMs":700},"eq":{"enabled":true,"bands":[1,2,3]},"player":"oops","headphones":{"enabled":true,"strength":0.5,"crossfeed":"extreme"}}"#).unwrap();
        let f = load_audio_file_from(&p);
        assert_eq!((f.audio.mode, f.audio.crossfade_ms, f.audio.replay_gain), (riff_core::OutputMode::Exclusive, 700, riff_core::ReplayGainMode::Album));
        assert_eq!(f.eq.bands, vec![1.0, 2.0, 3.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], "padded to 10 bands");
        assert_eq!(f.player, Some(PlayerState { position_at: f.player.as_ref().unwrap().position_at, ..Default::default() }), "unusable session → empty one");
        assert_eq!((f.headphones.enabled, f.headphones.strength, f.headphones.crossfeed), (true, 0.5, riff_core::CrossfeedLevel::Off));
        let kept: Vec<_> = std::fs::read_dir(&d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("audio.json.corrupt-")).collect();
        assert_eq!(kept.len(), 1, "a copy of the odd file is kept before the saver overwrites it");
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn truncated_audio_file_uses_the_backup_then_defaults() {
        let d = tmp("trunc");
        let p = d.join("audio.json");
        crate::persist::write_settings(&p, OLD_AUDIO_JSON.as_bytes()).unwrap();
        crate::persist::write_settings(&p, OLD_AUDIO_JSON.replace("\"volume\":0.42", "\"volume\":0.9").as_bytes()).unwrap();
        std::fs::write(&p, &OLD_AUDIO_JSON.as_bytes()[..200]).unwrap(); // power cut mid-write
        let f = load_audio_file_from(&p);
        assert_eq!(f.player.unwrap().volume, 0.42, "previous good version from audio.json.bak");
        assert_eq!(f.audio.mode, riff_core::OutputMode::Exclusive);
        // no backup at all → defaults, and the bad file is still preserved
        let _ = std::fs::remove_file(crate::persist::bak_path(&p));
        std::fs::write(&p, &OLD_AUDIO_JSON.as_bytes()[..200]).unwrap();
        let f = load_audio_file_from(&p);
        assert!(f.player.is_none());
        assert_eq!(f.audio, AudioSettings::default());
        let kept = std::fs::read_dir(&d).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("audio.json.corrupt-")).count();
        assert_eq!(kept, 2);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn smtc_is_only_touched_when_the_transport_moved() {
        use riff_core::PlaybackStatus::{Paused, Playing};
        let base = PlayerState { status: Playing, track_id: Some(1), position: 10.0, position_at: 1_000_000, duration: 200.0, ..Default::default() };
        let at = |ms: i64, pos: f64| PlayerState { position: pos, position_at: 1_000_000 + ms, ..base.clone() };
        assert!(!transport_changed(&base, &PlayerState { volume: 0.1, ..at(500, 10.5) }), "volume tick while playing");
        assert!(!transport_changed(&base, &PlayerState { queue: vec![3], ..at(2000, 12.2) }), "queue edit, position on schedule");
        assert!(transport_changed(&base, &at(500, 90.0)), "seek");
        assert!(transport_changed(&base, &PlayerState { status: Paused, ..at(500, 10.5) }));
        assert!(transport_changed(&base, &PlayerState { track_id: Some(2), ..at(0, 10.0) }));
        // a slow source being opened: reported when it starts and when it ends, not while it lasts
        let loading = PlayerState { loading: true, ..at(0, 0.0) };
        assert!(transport_changed(&base, &loading) && transport_changed(&loading, &PlayerState { loading: false, ..at(700, 0.0) }));
        assert!(!transport_changed(&loading, &PlayerState { loading: true, volume: 0.2, ..at(5000, 0.0) }), "still loading: the position is not expected to move");
        let paused = PlayerState { status: Paused, ..base.clone() };
        assert!(!transport_changed(&paused, &PlayerState { muted: true, position_at: 9_000_000, ..paused.clone() }), "paused: time passing is not a change");
    }
}
