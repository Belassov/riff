//! Listening history glue: measures how long each track was really listened to and writes one
//! `plays` row per play that passed the scrobble rule (≥ 50 % or ≥ 4 min; riff-library `history.rs`).
//! The same moment — and the same rule — is when a track's **play count** and `last_played` are
//! updated ([`count_play`]): a track that was only started or skipped through is not "played".
//! That part does not depend on the history setting; only the `plays` rows do.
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
//! After every change the UI gets `history:changed`.
//!
//! Spotify tracks (negative ids) go through the same tracker and the same rule: their play count
//! and `last_played` (kept by riff-spotify in `data/spotify/tracks.json`) are updated when the
//! play counts ([`count_spotify_play`]) — not at the first audible sample, as it used to be. They
//! get no `plays` row: the history table and the stats page are about the library.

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

/// Is the listener hearing the track? While a slow source is still being opened the engine
/// already reports `Playing` (`PlayerState::loading`, position standing still) — that wait is
/// not listening time, and a file that never opens must not become a play.
fn audible(s: &PlayerState) -> bool {
    s.status == PlaybackStatus::Playing && !s.loading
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
        let id = s.track_id; // library and Spotify tracks alike
        let stopped = s.status == PlaybackStatus::Stopped;
        match (self.cur.as_mut(), id) {
            (Some(c), Some(id)) if c.track_id == id => {
                c.advance(now);
                if s.duration > 0.0 {
                    c.duration = s.duration;
                }
                c.last_pos = s.position; // a seek moves the position without listening
                c.playing = audible(s);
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
                    playing: audible(s),
                });
                done
            }
        }
    }

    /// Engine `TrackStarted`: a new play of `id` begins (first audio heard / gapless boundary).
    pub fn on_track_started(&mut self, id: TrackId, now: i64) -> Option<Finished> {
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

/// What [`count_play`] wrote.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counted {
    /// `tracks.play_count` / `last_played` were updated.
    pub play_count: bool,
    /// A `plays` row was added.
    pub history_row: bool,
}

/// A finished play that passed the scrobble rule: the track's play count goes up (and
/// `last_played` moves to when the play began) — whether or not the history is being logged —
/// and, with the history on, a `plays` row is written. A play that does not count changes
/// nothing: skipping through twenty tracks leaves «Часто играю» / «Давно не играл» alone.
pub fn count_play(lib: &Library, p: &Finished, history_on: bool) -> Counted {
    let mut out = Counted::default();
    if !p.counts() || p.track_id < 0 {
        return out;
    }
    match lib.record_play_at(p.track_id, p.started_at) {
        Ok(true) => out.play_count = true,
        Ok(false) => return out, // the track was removed while it played: nothing to attach a play to
        Err(e) => log::warn!("history: play count of {}: {e:#}", p.track_id),
    }
    if history_on {
        match lib.add_play(p.track_id, p.started_at, p.listened, p.completed()) {
            Ok(()) => out.history_row = true,
            Err(e) => log::warn!("history: add play {}: {e:#}", p.track_id),
        }
    }
    out
}

/// [`count_play`] + the events the UI listens to: `library:patch` (the track with its new play
/// count) and `history:changed`.
fn write(lib: &Library, app: &tauri::AppHandle, p: &Finished) {
    let done = count_play(lib, p, enabled(lib));
    if done.play_count {
        if let Ok(Some(t)) = lib.track(p.track_id) {
            let _ = app.emit("library:patch", &riff_core::LibraryPatch { tracks: vec![t] });
        }
    }
    if done.history_row {
        let _ = app.emit("history:changed", ());
    }
}

/// A finished play of a Spotify track (negative id): counted by the same rule as a library
/// track's, through `record` (riff-spotify's own track store: `Spotify::record_play_at`). No
/// `plays` row (see the module docs). True = the counter went up.
pub fn count_spotify_play(p: &Finished, record: impl FnOnce(TrackId, i64) -> bool) -> bool {
    p.track_id < 0 && p.counts() && record(p.track_id, p.started_at)
}

fn record_spotify(p: &Finished) {
    count_spotify_play(p, |id, at| riff_spotify::get().is_some_and(|sp| sp.record_play_at(id, at)));
}

/// A play ended: record it when it counts. Called on the engine thread → the DB writes (which may
/// wait for a scan transaction) run on their own thread.
fn record(st: &AppState, done: Option<Finished>) {
    let Some(p) = done else { return };
    if !p.counts() {
        return;
    }
    if p.track_id < 0 {
        return record_spotify(&p); // in memory (riff-spotify's saver writes it out)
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
        if p.track_id < 0 {
            record_spotify(&p); // (`spotify::shutdown`, a later exit step, writes it to disk)
        } else if p.counts() {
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

    /// Minimal 16-bit mono WAV (the library needs a real file to make a track row).
    fn write_wav(path: &std::path::Path, secs: f64) {
        let rate = 8000u32;
        let n = (rate as f64 * secs) as u32 * 2;
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + n).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&rate.to_le_bytes());
        b.extend_from_slice(&(rate * 2).to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&n.to_le_bytes());
        b.resize(b.len() + n as usize, 0);
        std::fs::write(path, b).unwrap();
    }

    /// The play count follows the scrobble rule, not "the track was started" — with the history
    /// switched off as well; a `plays` row is written only while the history is on.
    #[test]
    fn play_count_goes_up_when_the_play_counts_not_when_the_track_starts() {
        let dir = std::env::temp_dir().join(format!("riff-history-count-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("music")).unwrap();
        let wav = dir.join("music").join("song.wav");
        write_wav(&wav, 1.0);
        let lib = Library::open(riff_library::LibraryPaths::in_dir(&dir.join("data"))).unwrap();
        let id = lib.import_paths(std::slice::from_ref(&wav)).unwrap()[0];
        let state = |lib: &Library| {
            let t = lib.track(id).unwrap().unwrap();
            (t.play_count, t.last_played, lib.history_stats(StatsRange::All).unwrap().plays)
        };
        assert_eq!(state(&lib), (0, None, 0));
        let play = |listened: f64, started_at: i64| Finished { track_id: id, started_at, listened, duration: 200.0 };

        // started and skipped after 20 s of 200 s: not a play — nothing changes
        assert_eq!(count_play(&lib, &play(20.0, T0), true), Counted::default());
        assert_eq!(state(&lib), (0, None, 0));
        // more than half: counted, logged, `last_played` = when it began
        assert_eq!(count_play(&lib, &play(120.0, T0 + 1000), true), Counted { play_count: true, history_row: true });
        assert_eq!(state(&lib), (1, Some(T0 + 1000), 1));
        // history switched off: the play still counts, no row
        assert_eq!(count_play(&lib, &play(200.0, T0 + 500_000), false), Counted { play_count: true, history_row: false });
        assert_eq!(state(&lib), (2, Some(T0 + 500_000), 1));
        // an older play reported late does not move `last_played` back
        assert!(count_play(&lib, &play(150.0, T0 + 2000), false).play_count);
        assert_eq!(state(&lib), (3, Some(T0 + 500_000), 1));
        // a track that is gone / a Spotify id: nothing to count, no panic
        assert_eq!(count_play(&lib, &Finished { track_id: 9999, ..play(150.0, T0) }, true), Counted::default());
        assert_eq!(state(&lib).2, 1, "no history row for a track that does not exist");
        assert_eq!(count_play(&lib, &Finished { track_id: -5, ..play(150.0, T0) }, true), Counted::default());
        drop(lib);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn time_spent_opening_a_slow_source_is_not_listening() {
        let loading = |pos: f64, at: f64| PlayerState { loading: true, ..st(Some(1), Playing, pos, at, 20.0) };
        let mut t = Tracker::new();
        // a short track on a sleeping network drive: "playing" but still opening for 12 s …
        assert_eq!(t.on_state(&loading(0.0, 0.0)), None);
        // … then it fails and the engine moves on: nothing was heard → no play at all
        assert_eq!(t.on_state(&st(Some(2), Playing, 0.0, 12.0, 200.0)), None);
        // same wait, but the file opens: only what is heard afterwards counts
        let mut t = Tracker::new();
        t.on_state(&loading(0.0, 0.0));
        assert_eq!(t.on_state(&st(Some(1), Playing, 0.0, 12.0, 20.0)), None);
        let done = t.on_state(&st(Some(2), Playing, 0.0, 17.0, 200.0)).unwrap();
        assert!((done.listened - 5.0).abs() < 1e-6, "{}", done.listened);
        assert!(!done.counts(), "5 s of a 20 s track (it was 17 s = a play before)");
        // a seek into a part that has to be opened again pauses the count as well
        let mut t = Tracker::new();
        t.on_state(&st(Some(1), Playing, 0.0, 0.0, 20.0));
        t.on_state(&loading(10.0, 4.0));
        let done = t.on_state(&st(Some(2), Playing, 0.0, 30.0, 200.0)).unwrap();
        assert!((done.listened - 4.0).abs() < 1e-6, "{}", done.listened);
    }

    /// Spotify tracks (negative ids) follow the same rule as library tracks: counted when the
    /// play has passed it, never at the start — and in riff-spotify's store, not in the library.
    #[test]
    fn spotify_plays_count_by_the_same_rule() {
        let mut t = Tracker::new();
        let counted = std::cell::RefCell::new(Vec::new());
        let count = |p: &Finished| {
            count_spotify_play(p, |id, at| {
                counted.borrow_mut().push((id, at));
                true
            })
        };
        // started (state, then the first audible sample) and skipped after 20 s of 200 s
        assert_eq!(t.on_state(&st(Some(-7), Playing, 0.0, 0.0, 200.0)), None);
        assert_eq!(t.on_track_started(-7, T0 + 150), None, "a start is not a play");
        let skipped = t.on_state(&st(Some(-8), Playing, 0.0, 20.0, 200.0)).unwrap();
        assert_eq!(skipped.track_id, -7);
        assert!(!count(&skipped), "20 s of 200 s");
        // the next one is listened to for 150 s, then a library track follows
        let played = t.on_state(&st(Some(3), Playing, 0.0, 170.0, 100.0)).unwrap();
        assert_eq!((played.track_id, played.started_at), (-8, T0 + 20_000));
        assert!((played.listened - 150.0).abs() < 1e-6);
        assert!(count(&played));
        assert_eq!(*counted.borrow(), vec![(-8, T0 + 20_000)], "counted once, with the time the play began");
        // a library play never goes to the Spotify store
        let local = t.on_state(&st(None, Stopped, 0.0, 270.0, 0.0)).unwrap();
        assert_eq!(local.track_id, 3);
        assert!(local.counts() && !count(&local));
        assert!(!count_spotify_play(&played, |_, _| false), "a track riff-spotify does not know");
        assert_eq!(counted.borrow().len(), 1);
    }

    #[test]
    fn restored_paused_session_is_ignored_and_a_spotify_track_ends_the_local_play() {
        let mut t = Tracker::new();
        // session restore: paused mid-track, never played → nothing
        assert_eq!(t.on_state(&st(Some(1), Paused, 50.0, 0.0, 200.0)), None);
        assert_eq!(t.on_state(&st(Some(2), Paused, 0.0, 500.0, 200.0)), None);
        // a Spotify track (negative id) ends the local play and is tracked like any other
        t.on_state(&st(Some(2), Playing, 0.0, 500.0, 200.0));
        let done = t.on_state(&st(Some(-7), Playing, 0.0, 620.0, 200.0)).unwrap();
        assert_eq!(done.track_id, 2);
        assert!((done.listened - 120.0).abs() < 1e-6);
        assert_eq!(t.on_track_started(-7, T0 + 621_000), None);
        let done = t.on_state(&st(None, Stopped, 0.0, 900.0, 0.0)).unwrap();
        assert_eq!(done.track_id, -7);
        assert!((done.listened - (200.0 + SLACK)).abs() < 1e-6, "capped by the track length: {}", done.listened);
        // starting the same local track again after listening to it is a new play
        t.on_state(&st(Some(3), Playing, 0.0, 1000.0, 100.0));
        t.on_state(&st(Some(3), Playing, 0.0, 1060.0, 100.0)); // restart from 0 (state first)
        let done = t.on_track_started(3, T0 + 1_060_100).unwrap();
        assert!((done.listened - 60.1).abs() < 0.01);
        assert!(done.counts());
    }
}
