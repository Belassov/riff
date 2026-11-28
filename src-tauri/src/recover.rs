//! Crash containment for the glue.
//!
//!   - [`install_panic_hook`]: every panic (any thread, any crate) is written to `data/riff.log`
//!     with thread name, location and a backtrace, and to stderr. The release build has no
//!     console, so before this a panic left no trace.
//!   - [`contain`] / [`OnDrop`]: worker threads (scan, analysis, session saver, system tick,
//!     Discord) survive a panic of one pass and never leave a "busy" flag set.
//!   - engine death: the engine recovers from single panics itself (riff-engine `player.rs`);
//!     when its thread ends for good (`Player::is_alive()` false) every transport command is a
//!     silent no-op. The watchdog thread notices (it checks after every panic the hook reports
//!     and every 2 s), marks the engine dead and emits `engine:status`; the UI then offers
//!     «Перезапустить» → [`restart_engine`] builds a new `Player` with the same settings and
//!     session.
//!   - [`fault_point`]: test instances only (`RIFF_TEST_MODE=1`) — `test_fault("scan")` arms a
//!     one-shot panic at the named point so the E2E suite can prove the recovery paths.

use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use parking_lot::Mutex;
use riff_core::EngineStatus;
use tauri::{AppHandle, Emitter, Manager};

use crate::state::AppState;

struct PanicNote {
    thread: String,
    message: String,
}

static ENGINE_DEAD: AtomicBool = AtomicBool::new(false);
static ENGINE_REASON: Mutex<Option<String>> = Mutex::new(None);
static NOTES: Mutex<Option<mpsc::Sender<PanicNote>>> = Mutex::new(None);

fn payload_text(p: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = p.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = p.downcast_ref::<String>() {
        s.clone()
    } else {
        "<non-string panic payload>".into()
    }
}

/// Call once, right after the logger is up.
pub fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let cur = std::thread::current();
        let thread = cur.name().unwrap_or("<unnamed>").to_string();
        let message = payload_text(info.payload());
        let at = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column())).unwrap_or_else(|| "<unknown>".into());
        let bt = std::backtrace::Backtrace::force_capture();
        // first line in the normal log format (the E2E log parser and `grep ERROR` find it)
        crate::logging::write_raw(&format!(
            "{:>8} ERROR riff_app::panic: thread '{thread}' panicked at {at}: {}\n{bt}",
            crate::logging::since_start_ms(),
            message.replace(['\r', '\n'], " ")
        ));
        prev(info); // stderr (debug builds, a console, the E2E harness)
        // never block in a panic hook: if the lock is busy the note is dropped (the log has it)
        if let Some(g) = NOTES.try_lock() {
            if let Some(tx) = g.as_ref() {
                let _ = tx.send(PanicNote { thread, message });
            }
        }
    }));
}

/// Run `f`; a panic inside is contained (the hook has already logged it) → `None`.
pub fn contain<T>(what: &str, f: impl FnOnce() -> T) -> Option<T> {
    match std::panic::catch_unwind(AssertUnwindSafe(f)) {
        Ok(v) => Some(v),
        Err(_) => {
            log::error!("{what}: recovered from a panic (details above)");
            None
        }
    }
}

/// Runs the closure when dropped — also while unwinding from a panic.
pub struct OnDrop<F: FnMut()>(pub F);

impl<F: FnMut()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

// ---------------------------------------------------------------------------------------------
// engine death + restart
// ---------------------------------------------------------------------------------------------

/// `engine:status` event / `get_engine_status`.
pub fn engine_status() -> EngineStatus {
    let alive = !ENGINE_DEAD.load(Ordering::SeqCst);
    EngineStatus { alive, reason: if alive { None } else { ENGINE_REASON.lock().clone() } }
}

/// Start the watchdog thread. It asks the engine whether it is still alive (`Player::is_alive`):
/// right after every panic the hook reports (a thread that gives up ends a moment later) and
/// every two seconds otherwise. The engine survives single panics on its own (it recovers and
/// reports an error); `is_alive()` only turns false when its thread ended for good.
pub fn spawn_watchdog(app: &AppHandle) {
    let (tx, rx) = mpsc::channel::<PanicNote>();
    *NOTES.lock() = Some(tx);
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("riff-watchdog".into()).spawn(move || {
        let mut last_panic: Option<(std::time::Instant, PanicNote)> = None;
        loop {
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(note) => {
                    last_panic = Some((std::time::Instant::now(), note));
                    std::thread::sleep(Duration::from_millis(150));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
            // only a recent panic explains a death (an old one from another thread does not)
            let recent = last_panic.as_ref().filter(|(at, _)| at.elapsed() < Duration::from_secs(15)).map(|(_, n)| n);
            contain("watchdog", || check_engine(&app, recent));
        }
    });
    if let Err(e) = spawned {
        log::warn!("watchdog thread: {e}");
    }
}

fn check_engine(app: &AppHandle, last_panic: Option<&PanicNote>) {
    let Some(st) = app.try_state::<Arc<AppState>>() else { return };
    // exit stops the engine on purpose; a known-dead engine is reported once
    if st.shutting_down.load(Ordering::SeqCst) || ENGINE_DEAD.load(Ordering::SeqCst) || st.player.is_alive() {
        return;
    }
    ENGINE_DEAD.store(true, Ordering::SeqCst);
    let reason = match last_panic {
        Some(n) => format!("thread '{}' panicked: {}", n.thread, n.message),
        None => "the engine thread ended".to_string(),
    };
    log::error!("audio engine stopped: {reason}");
    *ENGINE_REASON.lock() = Some(reason);
    st.on_engine_died();
    let _ = app.emit("engine:status", engine_status());
}

/// The new `Player` is in place.
pub fn engine_restarted(app: &AppHandle) {
    ENGINE_DEAD.store(false, Ordering::SeqCst);
    *ENGINE_REASON.lock() = None;
    let _ = app.emit("engine:status", engine_status());
}

#[tauri::command]
pub fn get_engine_status() -> EngineStatus {
    engine_status()
}

/// «Аудиодвижок остановился — перезапустить»: a new engine with the same settings, the session
/// restored paused at the last known position. A no-op while the engine is alive.
#[tauri::command]
pub async fn restart_engine(st: tauri::State<'_, Arc<AppState>>) -> Result<EngineStatus, String> {
    let s = st.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !ENGINE_DEAD.load(Ordering::SeqCst) {
            return Ok(engine_status());
        }
        contain("engine restart", || s.restart_engine()).ok_or_else(|| riff_core::i18n::tr("engine.restartFailed", "couldn't restart the audio engine"))?;
        Ok(engine_status())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------------------------
// fault injection (test instances only)
// ---------------------------------------------------------------------------------------------

static FAULT: Mutex<Option<String>> = Mutex::new(None);

/// A named place where a test instance can be told to panic once (`test_fault`). Costs one cached
/// boolean outside test mode.
pub fn fault_point(name: &str) {
    if !crate::testmode::enabled() {
        return;
    }
    let hit = {
        let mut f = FAULT.lock();
        if f.as_deref() == Some(name) {
            f.take().is_some()
        } else {
            false
        }
    };
    if hit {
        panic!("test fault: {name}");
    }
}

/// Test mode only. `"scan"` / `"saver"` / `"analysis"`: arm a one-shot panic at that
/// [`fault_point`]. `"engine"`: end the audio engine for good (`Player::shutdown` — the engine
/// recovers from single panics by itself, so that is the way to get a dead one) to exercise
/// detection + «Перезапустить».
#[tauri::command]
pub fn test_fault(app: AppHandle, point: String) -> Result<(), String> {
    if !crate::testmode::enabled() {
        return Err("test mode only".into());
    }
    if point == "engine" {
        let st = app.try_state::<Arc<AppState>>().ok_or("backend not started")?.inner().clone();
        log::warn!("test mode: shutting the audio engine down");
        std::thread::spawn(move || st.player.shutdown());
        return Ok(());
    }
    log::warn!("test mode: fault armed at '{point}'");
    *FAULT.lock() = Some(point);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contain_reports_a_panic_and_runs_drop_guards() {
        let flag = Arc::new(AtomicBool::new(true));
        let f2 = flag.clone();
        let r = contain("test", move || {
            let _reset = OnDrop(move || f2.store(false, Ordering::SeqCst));
            if std::hint::black_box(true) {
                panic!("boom");
            }
            1
        });
        assert_eq!(r, None);
        assert!(!flag.load(Ordering::SeqCst), "the busy flag was cleared while unwinding");
        assert_eq!(contain("test", || 2), Some(2));
    }

    #[test]
    fn panic_payloads() {
        assert_eq!(payload_text(&"a"), "a");
        assert_eq!(payload_text(&String::from("b")), "b");
        assert_eq!(payload_text(&5u8), "<non-string panic payload>");
    }
}
