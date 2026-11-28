//! Listening history glue: measures how long each track was really listened to and writes one
//! `plays` row per play that passed the scrobble rule (≥ 50 % or ≥ 4 min; riff-library `history.rs`).
//!
//! The engine does not stream the position — it emits a `PlayerState` on every discontinuity
//! (play / pause / seek / track change / stop) and `TrackStarted` once per play. [`Tracker`] turns
//! those into listened seconds: while playing, wall-clock time between two events counts (capped by
//! what was left of the track, so a sleeping PC or a stalled device adds nothing); paused time and
//! seeked-over audio do not. A play ends on track change, `TrackStarted` (gapless transition, repeat
//! one, starting the same track again), stop, or app exit ([`flush`]).
//!
//! Hooks: `state.rs` `on_state` → [`on_state`], `on_track_started` → [`on_track_started`];
//! `lib.rs` exit → [`flush`]. Setting «Вести историю прослушиваний» = library setting
//! `history_enabled` ("0" = off, default on), set by the UI through `set_history_enabled`.
//! Spotify tracks (negative ids) are not recorded. After every change the UI gets `history:changed`.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use riff_core::{HistoryStats, PlaybackStatus, PlayerState, StatsRange, TrackId};
use riff_library::Library;
use tauri::{Emitter, State};

use crate::state::AppState;

/// Extra seconds allowed beyond "what was left of the track" between two events (timer jitter,
/// the heard position lagging the decoded one).
const SLACK: f64 = 2.0;
/// `TrackStarted` for the track whose session began less than this ago is the same play
/// (a fresh start emits the state first, then `TrackStarted` when the first audio is heard).
const SAME_PLAY_SECS: f64 = 3.0;

/// A finished play (not yet checked against the scrobble rule).
#[derive(Debug, Clone, PartialEq)]
pub struct Finished {
    pub track_id: TrackId,
    /// Unix ms when the play began.
    pub started_at: i64,
    /// Really listened seconds.
    pub listened: f64,
    /// Track duration (0 = unknown).
    pub duration: f64,
}

impl Finished {
    pub fn counts(&self) -> bool {
        riff_library::history::counts_as_play(self.listened, self.duration)
    }

    /// Heard (almost) to the end.
    pub fn completed(&self) -> bool {
        self.duration > 0.0 && self.listened >= self.duration - 3.0
    }
}

#[derive(Debug)]
struct Session {
    track_id: TrackId,
    started_at: i64,
    listened: f64,
    duration: f64,
    /// Position / wall clock (unix ms) at the last event.
    last_pos: f64,
    last_at: i64,
    playing: bool,
}

impl Session {
    /// Count the time since the last event (if it was playing).
    fn advance(&mut self, now: i64) {
        if self.playing {
            let dt = ((now - self.last_at) as f64 / 1000.0).max(0.0);
            let left = if self.duration > 0.0 { (self.duration - self.last_pos).max(0.0) + SLACK } else { dt };
            let add = dt.min(left);
            self.listened += add;
            self.last_pos += add;
        }
        self.last_at = now;
    }
}

/// Pure listened-time state machine (no I/O; unit-tested below).
#[derive(Debug, Default)]
pub struct Tracker {
    cur: Option<Session>,
}

impl Tracker {
    pub const fn new() -> Self {
        Self { cur: None }
    }

    fn finish(&mut self, now: i64) -> Option<Finished> {
        let mut c = self.cur.take()?;
        c.advance(now);
        (c.listened > 0.0).then_some(Finished { track_id: c.track_id, started_at: c.started_at, listened: c.listened, duration: c.duration })
    }

    /// Every engine state change. Returns the play that just ended, if any.
    pub fn on_state(&mut self, s: &PlayerState) -> Option<Finished> {
        let now = s.position_at;
        let id = s.track_id.filter(|id| *id >= 0); // library tracks only
        let stopped = s.status == PlaybackStatus::Stopped;
        match (self.cur.as_mut(), id) {
            (Some(c), Some(id)) if c.track_id == id => {
                c.advance(now);
                if s.duration > 0.0 {
                    c.duration = s.duration;
                }
                c.last_pos = s.position; // a seek moves the position without listening
                c.playing = s.status == PlaybackStatus::Playing;
                if stopped {
                    return self.finish(now); // playing it again after a stop is a new play
                }
                None
            }
            _ => {
                let done = self.finish(now);
                self.cur = id.filter(|_| !stopped).map(|id| Session {
                    track_id: id,
                    started_at: now,
                    listened: 0.0,
                    duration: s.duration.max(0.0),
                    last_pos: s.position,
                    last_at: now,
                    playing: s.status == PlaybackStatus::Playing,
                });
                done
            }
        }
    }

    /// Engine `TrackStarted`: a new play of `id` begins (first audio heard / gapless boundary).
    pub fn on_track_started(&mut self, id: TrackId, now: i64) -> Option<Finished> {
        if id < 0 {
            return self.finish(now);
        }
        if let Some(c) = self.cur.as_mut().filter(|c| c.track_id == id) {
            c.advance(now);
            if c.listened < SAME_PLAY_SECS {
                return None; // its start was already seen through `on_state`
            }
        }
        let done = self.finish(now);
        self.cur = Some(Session { track_id: id, started_at: now, listened: 0.0, duration: 0.0, last_pos: 0.0, last_at: now, playing: true });
        done
    }

    /// App exit: end the current play now.
    pub fn flush(&mut self, now: i64) -> Option<Finished> {
        self.finish(now)
    }
}

static TRACKER: Mutex<Tracker> = Mutex::new(Tracker::new());
/// 0 = not loaded yet, 1 = off, 2 = on.
static ENABLED: AtomicU8 = AtomicU8::new(0);

fn enabled(lib: &Library) -> bool {
    match ENABLED.load(Ordering::Relaxed) {
        0 => {
            let on = lib.get_setting("history_enabled").ok().flatten().is_none_or(|v| v != "0" && v != "false");
            ENABLED.store(if on { 2 } else { 1 }, Ordering::Relaxed);
            on
        }
        v => v == 2,
    }
}

fn write(lib: &Library, app: &tauri::AppHandle, p: &Finished) {
    match lib.add_play(p.track_id, p.started_at, p.listened, p.completed()) {
        Ok(()) => {
            let _ = app.emit("history:changed", ());
        }
        Err(e) => log::warn!("history: add play {}: {e:#}", p.track_id),
    }
}

/// A play ended: record it when it counts. Called on the engine thread → the DB write (which may
/// wait for a scan transaction) runs on its own thread.
fn record(st: &AppState, done: Option<Finished>) {
    let Some(p) = done else { return };
    if !p.counts() || !enabled(&st.lib) {
        return;
    }
    let (lib, app) = (st.lib.clone(), st.app.clone());
    std::thread::spawn(move || write(&lib, &app, &p));
}

pub fn on_state(st: &AppState, s: &PlayerState) {
    let done = TRACKER.lock().on_state(s);
    record(st, done);
}

pub fn on_track_started(st: &AppState, id: TrackId) {
    let done = TRACKER.lock().on_track_started(id, riff_core::now_ms());
    record(st, done);
}

/// App exit: the track that is playing right now still counts (written synchronously).
pub fn flush(st: &AppState) {
    if let Some(p) = TRACKER.lock().flush(riff_core::now_ms()) {
        if p.counts() && enabled(&st.lib) {
            write(&st.lib, &st.app, &p);
        }
    }
}

// ---------------------------------------------------------------- commands

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

fn e<E: std::fmt::Display>(err: E) -> String {
    format!("{err:#}")
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(e)?
}

/// Stats page data (cached in the library per range).
#[tauri::command]
pub async fn history_stats(st: S<'_>, range: StatsRange) -> R<HistoryStats> {
    let lib = st.lib.clone();
    blocking(move || lib.history_stats(range).map(|s| (*s).clone()).map_err(e)).await
}

/// «Вести историю прослушиваний» (persisted in the library settings).
#[tauri::command]
pub async fn set_history_enabled(st: S<'_>, on: bool) -> R<()> {
    let lib = st.lib.clone();
    blocking(move || {
        if enabled(&lib) != on {
            lib.set_setting("history_enabled", Some(if on { "1" } else { "0" })).map_err(e)?;
            ENABLED.store(if on { 2 } else { 1 }, Ordering::Relaxed);
        }
        Ok(())
    })
    .await
}

/// «Очистить историю»: deletes the history rows only (play counts stay).
#[tauri::command]
pub async fn clear_history(st: S<'_>) -> R<()> {
    let s = st.inner().clone();
    blocking(move || {
        let n = s.lib.clear_history().map_err(e)?;
        log::info!("history cleared: {n} plays");
        let _ = s.app.emit("history:changed", ());
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_800_000_000_000;

    fn st(track: Option<TrackId>, status: PlaybackStatus, pos: f64, at_s: f64, dur: f64) -> PlayerState {
        PlayerState { status, track_id: track, position: pos, position_at: T0 + (at_s * 1000.0) as i64, duration: dur, ..Default::default() }
    }
    use PlaybackStatus::{Paused, Playing, Stopped};

    #[test]
    fn counts_play_time_not_pauses_or_seeks() {
        let mut t = Tracker::new();
        assert_eq!(t.on_state(&st(Some(1), Playing, 0.0, 0.0, 200.0)), None);
        assert_eq!(t.on_track_started(1, T0 + 100), None); // same play (first audio heard)
        assert_eq!(t.on_state(&st(Some(1), Paused, 30.0, 30.0, 200.0)), None); // 30 s listened
        assert_eq!(t.on_state(&st(Some(1), Playing, 30.0, 630.0, 200.0)), None); // 10 min pause: nothing
        assert_eq!(t.on_state(&st(Some(1), Playing, 150.0, 640.0, 200.0)), None); // +10 s, then seek to 150
        // next track after 20 more seconds
        let done = t.on_state(&st(Some(2), Playing, 0.0, 660.0, 100.0)).unwrap();
        assert_eq!(done.track_id, 1);
        assert_eq!(done.started_at, T0);
        assert!((done.listened - 60.0).abs() < 1e-6, "{}", done.listened);
        assert!(!done.counts()); // 60 s of 200 s
        assert!(!done.completed());
    }

    #[test]
    fn gapless_transition_and_completion() {
        let mut t = Tracker::new();
        t.on_state(&st(Some(1), Playing, 0.0, 0.0, 180.0));
        // heard boundary: TrackStarted(2) comes first, then the state
        let done = t.on_track_started(2, T0 + 180_000).unwrap();
        assert_eq!((done.track_id, done.duration), (1, 180.0));
        assert!((done.listened - 180.0).abs() < 1e-6);
        assert!(done.counts() && done.completed());
        assert_eq!(t.on_state(&st(Some(2), Playing, 0.0, 180.05, 240.0)), None);
        // repeat one: the same track starts again → the previous play ends
        let done = t.on_track_started(2, T0 + 420_000).unwrap();
        assert_eq!(done.track_id, 2);
        assert_eq!(done.started_at, T0 + 180_000);
        assert!((done.listened - 240.0).abs() < 0.1);
        assert!(done.completed());
        // stop ends the play; 130 s of 240 s counts (≥ 50 %)
        t.on_state(&st(Some(2), Playing, 0.0, 420.0, 240.0));
        let done = t.on_state(&st(Some(2), Stopped, 0.0, 550.0, 240.0)).unwrap();
        assert!((done.listened - 130.0).abs() < 0.1);
        assert!(done.counts() && !done.completed());
        assert_eq!(t.flush(T0 + 999_000), None);
    }

    #[test]
    fn stalls_are_capped_and_exit_flushes() {
        let mut t = Tracker::new();
        t.on_state(&st(Some(5), Playing, 100.0, 0.0, 120.0));
        // the PC slept for an hour while "playing": only what was left of the track (+ slack) counts
        let done = t.on_state(&st(Some(6), Playing, 0.0, 3600.0, 300.0)).unwrap();
        assert!((done.listened - (20.0 + SLACK)).abs() < 1e-6, "{}", done.listened);
        // four minutes of a long track count; exit flushes the running play
        let done = t.flush(T0 + (3600 + 250) * 1000).unwrap();
        assert_eq!(done.track_id, 6);
        assert!((done.listened - 250.0).abs() < 1e-6);
        assert!(done.counts());
        assert_eq!(t.flush(T0), None);
    }

    #[test]
    fn restored_paused_session_and_spotify_are_ignored() {
        let mut t = Tracker::new();
        // session restore: paused mid-track, never played → nothing
        assert_eq!(t.on_state(&st(Some(1), Paused, 50.0, 0.0, 200.0)), None);
        assert_eq!(t.on_state(&st(Some(2), Paused, 0.0, 500.0, 200.0)), None);
        // Spotify track (negative id): not tracked, and it ends the local play
        t.on_state(&st(Some(2), Playing, 0.0, 500.0, 200.0));
        let done = t.on_state(&st(Some(-7), Playing, 0.0, 620.0, 200.0)).unwrap();
        assert_eq!(done.track_id, 2);
        assert!((done.listened - 120.0).abs() < 1e-6);
        assert_eq!(t.on_track_started(-7, T0 + 621_000), None);
        assert_eq!(t.on_state(&st(None, Stopped, 0.0, 900.0, 0.0)), None);
        // starting the same local track again after listening to it is a new play
        t.on_state(&st(Some(3), Playing, 0.0, 1000.0, 100.0));
        t.on_state(&st(Some(3), Playing, 0.0, 1060.0, 100.0)); // restart from 0 (state first)
        let done = t.on_track_started(3, T0 + 1_060_100).unwrap();
        assert!((done.listened - 60.1).abs() < 0.01);
        assert!(done.counts());
    }
}
