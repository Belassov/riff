//! Sleep timer: pause after N minutes with a gentle 20 s volume fade, then put the volume back
//! (paused, so silent). Moving the volume during the fade cancels the timer («I'm awake»).
//!
//! Backend, not UI: the timer matters most when the window sits in the tray at night — and a
//! hidden page gets no rAF and throttled timers (1/s, then 1/min after 5 min: the fade and the
//! final pause would slip by up to a minute). Here one thread waits on a condvar (≤ 1 s at a time,
//! so a suspended PC wakes into the right state) and steps the fade every 250 ms.
//! The UI mirrors the state (`sleep:state`, `features/transport/sleep.ts`) and shows the toasts.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use parking_lot::{Condvar, Mutex};
use riff_core::{now_ms, PlaybackStatus, PlayerState, SleepEnd, SleepTimer};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::AppState;

/// The fade before the pause.
const FADE_MS: i64 = 20_000;
/// Fade step.
const STEP: Duration = Duration::from_millis(250);
/// Longest single wait (wall-clock check: suspend / clock changes).
const MAX_WAIT_MS: i64 = 1000;
/// A volume change the fade did not make (more than this) = the user is awake.
const AWAKE_DELTA: f32 = 0.02;
/// Longest timer (24 h).
const MAX_MINUTES: f64 = 24.0 * 60.0;

#[derive(Default)]
struct Inner {
    ends_at: Option<i64>,
    minutes: Option<f64>,
    /// Fade in progress: (volume before it, last volume the fade set).
    fade: Option<(f32, f32)>,
    /// Stop at the end of this local album (arming `stop_after_current` on its last track).
    album_id: Option<i64>,
    /// Whether this timer armed `stop_after_current` itself (so cancel/album-change can clear it).
    armed_stop: bool,
}

impl Inner {
    fn view(&self, ended: Option<SleepEnd>) -> SleepTimer {
        SleepTimer { ends_at: self.ends_at, minutes: self.minutes, ended, after_album: self.album_id.is_some() }
    }
}

struct Sleep {
    app: AppHandle,
    inner: Mutex<Inner>,
    cv: Condvar,
}

static SLEEP: OnceLock<Arc<Sleep>> = OnceLock::new();
/// Fast-path lock-free check for `on_state` while after-album mode is inactive.
static ALBUM_WATCHING: AtomicBool = AtomicBool::new(false);

/// One step of the fade: volume at `left_ms` before the end, starting from `from`
/// (square of the linear ramp ≈ equal loudness), rounded to 1/1000.
pub fn fade_volume(from: f32, left_ms: i64) -> f32 {
    let k = (left_ms.clamp(0, FADE_MS) as f32) / FADE_MS as f32;
    (from * k * k * 1000.0).round() / 1000.0
}

/// What to do now: the pure part of the timer thread (unit-tested).
#[derive(Debug, PartialEq)]
enum Step {
    /// Nothing to do until then (ms from now).
    Wait(i64),
    /// Time is up: pause, then restore this volume (`None` = the current one).
    Finish(Option<f32>),
    /// The user moved the volume during the fade.
    Awake,
    /// Set this fade volume, check again after `STEP`.
    Fade(f32),
}

fn plan(inner: &mut Inner, now: i64, playing: bool, volume: f32) -> Option<Step> {
    let end = inner.ends_at?;
    let left = end - now;
    if left <= 0 {
        let from = inner.fade.map(|f| f.0);
        *inner = Inner::default();
        return Some(Step::Finish(from));
    }
    if left > FADE_MS {
        return Some(Step::Wait((left - FADE_MS).min(MAX_WAIT_MS)));
    }
    if !playing {
        return Some(Step::Wait(STEP.as_millis() as i64)); // paused meanwhile: no fade, still pause + restore at the end
    }
    let from = match inner.fade {
        None => volume,
        Some((_, last)) if (volume - last).abs() > AWAKE_DELTA => {
            *inner = Inner::default(); // nothing to restore: the user set the volume they want
            return Some(Step::Awake);
        }
        Some((from, _)) => from,
    };
    let v = fade_volume(from, left);
    inner.fade = Some((from, v));
    Some(Step::Fade(v))
}

impl Sleep {
    fn state(&self) -> Option<Arc<AppState>> {
        self.app.try_state::<Arc<AppState>>().map(|s| s.inner().clone())
    }

    fn emit(&self, t: &SleepTimer) {
        let _ = self.app.emit("sleep:state", t);
    }

    fn run(self: Arc<Self>) {
        let mut g = self.inner.lock();
        loop {
            if g.ends_at.is_none() {
                self.cv.wait(&mut g);
                continue;
            }
            let Some(st) = self.state() else {
                self.cv.wait_for(&mut g, Duration::from_secs(1));
                continue;
            };
            let (playing, volume) = {
                let last = st.last.lock();
                (last.status == PlaybackStatus::Playing, last.volume)
            };
            match plan(&mut g, now_ms(), playing, volume) {
                None => {}
                Some(Step::Wait(ms)) => {
                    self.cv.wait_for(&mut g, Duration::from_millis(ms.max(1) as u64));
                }
                Some(Step::Fade(v)) => {
                    st.player.set_volume(v);
                    self.cv.wait_for(&mut g, STEP);
                }
                Some(Step::Awake) => {
                    let t = g.view(Some(SleepEnd::Cancelled));
                    drop(g);
                    log::info!("sleep timer: volume moved during the fade → cancelled");
                    self.emit(&t);
                    g = self.inner.lock();
                }
                Some(Step::Finish(from)) => {
                    let t = g.view(Some(SleepEnd::Stopped));
                    drop(g);
                    log::info!("sleep timer: time is up → pause");
                    finish(&st, from);
                    self.emit(&t);
                    g = self.inner.lock();
                }
            }
        }
    }

    /// Apply a command; a fade in progress is undone (volume back) when `undo_fade`.
    fn change(&self, f: impl FnOnce(&mut Inner), undo_fade: bool) -> SleepTimer {
        let (t, restore, disarm) = {
            let mut g = self.inner.lock();
            let restore = if undo_fade { g.fade.take().map(|f| f.0) } else { None };
            let was_armed = g.armed_stop;
            f(&mut g);
            let disarm = was_armed && g.album_id.is_none();
            if g.album_id.is_none() {
                g.armed_stop = false;
            }
            ALBUM_WATCHING.store(g.album_id.is_some(), Ordering::Relaxed);
            self.cv.notify_all();
            (g.view(None), restore, disarm)
        };
        if let Some(st) = self.state() {
            if let Some(v) = restore {
                st.player.set_volume(v);
            }
            if disarm {
                st.player.set_stop_after_current(false);
            }
        }
        self.emit(&t);
        t
    }
}

/// Pause, then put the volume back once the engine has paused (restoring it during the 5 ms pause
/// fade would let the last milliseconds through at full volume).
fn finish(st: &Arc<AppState>, from: Option<f32>) {
    let from = from.unwrap_or_else(|| st.last.lock().volume);
    st.player.pause();
    for _ in 0..40 {
        if st.last.lock().status != PlaybackStatus::Playing {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    std::thread::sleep(Duration::from_millis(30));
    st.player.set_volume(from);
}

fn get() -> Option<&'static Arc<Sleep>> {
    SLEEP.get()
}

/// Start the timer thread (once; `start_backend` may run again after a startup error).
pub fn init(app: &AppHandle) {
    let s = Arc::new(Sleep { app: app.clone(), inner: Mutex::new(Inner::default()), cv: Condvar::new() });
    if SLEEP.set(s.clone()).is_err() {
        return;
    }
    if let Err(e) = std::thread::Builder::new().name("riff-sleep".into()).spawn(move || s.run()) {
        log::warn!("sleep timer thread: {e}");
    }
}

/// Exit during a fade: the saved session gets the volume from before the fade, not the faded one.
pub fn on_exit(st: &AppState) {
    let Some(s) = get() else { return };
    let Some((from, _)) = s.inner.lock().fade.take() else { return };
    st.player.set_volume(from);
    let _ = st.player.is_responsive(Duration::from_millis(300)); // processed in order → `state()` has it
    st.last.lock().volume = from; // (a dead engine's session is saved from `last`)
}

fn minutes_ok(m: f64) -> Result<f64, String> {
    if m.is_finite() && m > 0.0 {
        Ok(m.min(MAX_MINUTES))
    } else {
        Err(format!("bad sleep timer length: {m}"))
    }
}

fn track_album_id(st: &AppState, id: i64) -> Option<i64> {
    if id < 0 {
        return None;
    }
    st.lib.track(id).ok().flatten().map(|t| t.album_id).filter(|&a| a > 0)
}

/// Called from `AppState::on_state` to keep «stop after current album» synced with the queue/context.
pub fn on_state(st: &Arc<AppState>, s: &PlayerState) {
    if !ALBUM_WATCHING.load(Ordering::Relaxed) {
        return;
    }
    let Some(sleep) = get() else { return };
    let mut set_stop: Option<bool> = None;
    let mut emit_view: Option<SleepTimer> = None;
    {
        let mut g = sleep.inner.lock();
        let Some(aid) = g.album_id else {
            ALBUM_WATCHING.store(false, Ordering::Relaxed);
            return;
        };
        if s.status == PlaybackStatus::Stopped {
            let ended = if g.armed_stop { Some(SleepEnd::Stopped) } else { None };
            g.album_id = None;
            g.armed_stop = false;
            ALBUM_WATCHING.store(false, Ordering::Relaxed);
            emit_view = Some(g.view(ended));
        } else {
            let cur_aid = s.track_id.and_then(|id| track_album_id(st, id));
            if cur_aid != Some(aid) {
                let disarm = g.armed_stop && s.stop_after_current;
                g.album_id = None;
                g.armed_stop = false;
                ALBUM_WATCHING.store(false, Ordering::Relaxed);
                if disarm {
                    set_stop = Some(false);
                }
                emit_view = Some(g.view(None));
            } else {
                let next_same = s.up_next.first().and_then(|&id| track_album_id(st, id)) == Some(aid);
                if !next_same {
                    if !s.stop_after_current {
                        g.armed_stop = true;
                        set_stop = Some(true);
                    }
                } else if g.armed_stop && s.stop_after_current {
                    g.armed_stop = false;
                    set_stop = Some(false);
                }
            }
        }
    }
    if let Some(on) = set_stop {
        st.player.set_stop_after_current(on);
    }
    if let Some(v) = emit_view {
        sleep.emit(&v);
    }
}

#[tauri::command]
pub fn get_sleep_timer() -> SleepTimer {
    get().map(|s| s.inner.lock().view(None)).unwrap_or_default()
}

/// (Re)start: pause `minutes` from now. A fade in progress is undone first.
#[tauri::command]
pub fn sleep_start(minutes: f64) -> Result<SleepTimer, String> {
    let m = minutes_ok(minutes)?;
    let s = get().ok_or("backend not started")?;
    Ok(s.change(
        |g| {
            g.ends_at = Some(now_ms() + (m * 60_000.0).round() as i64);
            g.minutes = Some(m);
            g.album_id = None;
        },
        true,
    ))
}

/// Push the end back by `minutes` (starts a timer when none runs). A fade in progress is undone.
#[tauri::command]
pub fn sleep_extend(minutes: f64) -> Result<SleepTimer, String> {
    let m = minutes_ok(minutes)?;
    let s = get().ok_or("backend not started")?;
    Ok(s.change(
        |g| {
            g.album_id = None;
            match g.ends_at {
                Some(end) => {
                    g.ends_at = Some(end + (m * 60_000.0).round() as i64);
                    g.minutes = None;
                }
                None => {
                    g.ends_at = Some(now_ms() + (m * 60_000.0).round() as i64);
                    g.minutes = Some(m);
                }
            }
        },
        true,
    ))
}

/// Stop cleanly once the currently playing album finishes (arms `stop_after_current` on its last track).
#[tauri::command]
pub fn sleep_after_album(st: tauri::State<'_, Arc<AppState>>) -> Result<SleepTimer, String> {
    let last = st.last.lock().clone();
    let tid = last.track_id.ok_or("nothing playing")?;
    let aid = track_album_id(&st, tid).ok_or("no local album playing")?;
    let s = get().ok_or("backend not started")?;
    let t = s.change(
        |g| {
            g.ends_at = None;
            g.minutes = None;
            g.album_id = Some(aid);
            g.armed_stop = false;
        },
        true,
    );
    on_state(&st, &last);
    Ok(t)
}

/// Switch off; a fade in progress puts the volume back.
#[tauri::command]
pub fn sleep_cancel() -> SleepTimer {
    match get() {
        Some(s) => s.change(|g| *g = Inner::default(), true),
        None => SleepTimer::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn running(ends_at: i64) -> Inner {
        Inner { ends_at: Some(ends_at), minutes: Some(15.0), fade: None, album_id: None, armed_stop: false }
    }

    #[test]
    fn fade_curve() {
        assert_eq!(fade_volume(0.8, FADE_MS), 0.8);
        assert_eq!(fade_volume(0.8, FADE_MS / 2), 0.2);
        assert_eq!(fade_volume(0.8, 0), 0.0);
        assert_eq!(fade_volume(0.5, FADE_MS * 3), 0.5, "clamped before the fade");
    }

    #[test]
    fn waits_until_the_fade_in_short_steps() {
        let mut g = running(100_000);
        assert_eq!(plan(&mut g, 0, true, 0.5), Some(Step::Wait(MAX_WAIT_MS)));
        assert_eq!(plan(&mut g, 100_000 - FADE_MS - 300, true, 0.5), Some(Step::Wait(300)));
        assert_eq!(plan(&mut Inner::default(), 0, true, 0.5), None, "off");
    }

    #[test]
    fn fades_then_pauses_and_restores() {
        let end = 100_000;
        let mut g = running(end);
        let Some(Step::Fade(v1)) = plan(&mut g, end - FADE_MS / 2, true, 0.8) else { panic!() };
        assert_eq!(v1, 0.2);
        // the engine reports what the fade set → the fade goes on from the same start volume
        let Some(Step::Fade(v2)) = plan(&mut g, end - FADE_MS / 4, true, v1) else { panic!() };
        assert_eq!(v2, 0.05);
        assert_eq!(plan(&mut g, end + 5, true, v2), Some(Step::Finish(Some(0.8))));
        assert!(g.ends_at.is_none() && g.fade.is_none(), "off after the end");
    }

    #[test]
    fn moving_the_volume_during_the_fade_cancels() {
        let end = 100_000;
        let mut g = running(end);
        assert!(matches!(plan(&mut g, end - 10_000, true, 0.8), Some(Step::Fade(_))));
        assert_eq!(plan(&mut g, end - 9_750, true, 0.6), Some(Step::Awake));
        assert!(g.ends_at.is_none());
    }

    #[test]
    fn paused_meanwhile_no_fade_but_still_finishes() {
        let end = 100_000;
        let mut g = running(end);
        assert_eq!(plan(&mut g, end - 5_000, false, 0.7), Some(Step::Wait(250)));
        assert!(g.fade.is_none());
        assert_eq!(plan(&mut g, end, false, 0.7), Some(Step::Finish(None)));
    }

    #[test]
    fn lengths() {
        assert!(minutes_ok(0.0).is_err() && minutes_ok(f64::NAN).is_err() && minutes_ok(-1.0).is_err());
        assert_eq!(minutes_ok(15.0), Ok(15.0));
        assert_eq!(minutes_ok(1e9), Ok(MAX_MINUTES));
    }
}
