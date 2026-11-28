//! Decoder opens, off the time-critical threads.
//!
//! `open_decoder` blocks: a disk that has spun down, a network share, an `ffprobe` + `ffmpeg`
//! spawn (WavPack, DSD …) or a Spotify stream (metadata, key, CDN) can take seconds. Done on the
//! producer thread it starves the ring of the track that is still playing (audible dropout ~15 s
//! before the end); done on the engine thread it freezes the transport. So every open the player
//! needs runs here, on a short-lived helper thread, and the result is handed to a callback
//! (which posts it to the engine's / the decoder thread's command channel).
//!
//! One thread per open rather than one long-lived worker: an open that hangs on a dead source
//! must not hold up the next one ("a newer command cancels a pending open" — the stale result is
//! simply dropped by its receiver when it finally arrives). A cap keeps a row of hung opens from
//! piling up threads without bound.

use crate::decode::{open_decoder, Decoder};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

pub(crate) type OpenResult = anyhow::Result<Box<dyn Decoder>>;

/// Opens in flight at once (a hung source keeps its thread until the OS gives up).
const MAX_IN_FLIGHT: usize = 16;
static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

struct Slot;

impl Drop for Slot {
    fn drop(&mut self) {
        IN_FLIGHT.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Too many opens are hanging at once (`MAX_IN_FLIGHT`): the source of *this* request was never
/// looked at. Not the track's fault — the player must not skip on because of it.
#[derive(Debug)]
pub(crate) struct OpenerBusy;

impl std::fmt::Display for OpenerBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "too many sources are still being opened ({MAX_IN_FLIGHT})")
    }
}

impl std::error::Error for OpenerBusy {}

/// Text of a panic payload (`&str` / `String` payloads; anything else → a placeholder).
pub(crate) fn panic_text(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_else(|| "unknown panic".into())
}

/// Open `path` for `[start, end)` on a helper thread; `done` gets the result (on that thread —
/// or on the caller's when no thread could be started). A panic inside a decoder is an `Err`.
pub(crate) fn open_async(path: PathBuf, start: f64, end: Option<f64>, done: impl FnOnce(OpenResult) + Send + 'static) {
    if IN_FLIGHT.fetch_add(1, Ordering::AcqRel) >= MAX_IN_FLIGHT {
        IN_FLIGHT.fetch_sub(1, Ordering::AcqRel);
        return done(Err(anyhow::Error::new(OpenerBusy)));
    }
    let slot = Slot;
    // `done` must run exactly once, also when the thread cannot be spawned: park it in a cell
    // both paths can take it from.
    let done = std::sync::Arc::new(parking_lot::Mutex::new(Some(done)));
    let done2 = done.clone();
    let spawned = std::thread::Builder::new().name("riff-opener".into()).spawn(move || {
        let _slot = slot;
        // Like the decoder thread it works for: a library scan or loudness analysis on every
        // core must not delay the next track's open (or a user's "play") behind its backlog.
        #[cfg(windows)]
        unsafe {
            use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL};
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
        }
        let t0 = Instant::now();
        let result = match catch_unwind(AssertUnwindSafe(|| open_decoder(&path, start, end))) {
            Ok(r) => r,
            Err(p) => {
                let msg = panic_text(p.as_ref());
                log::error!("decoder open panicked for {}: {msg}", path.display());
                Err(anyhow::anyhow!("decoder panicked while opening: {msg}"))
            }
        };
        let ms = t0.elapsed().as_millis();
        if ms >= 500 {
            log::info!("slow open: {} took {ms} ms", path.display());
        }
        if let Some(f) = done2.lock().take() {
            f(result);
        }
    });
    if let Err(e) = spawned {
        if let Some(f) = done.lock().take() {
            f(Err(anyhow::anyhow!("cannot start an opener thread: {e}")));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::tests::{temp_dir, write_test_wav};
    use std::time::Duration;

    #[test]
    fn opens_off_thread_and_reports_errors_and_panics() {
        let dir = temp_dir("opener");
        let p = write_test_wav(&dir, "a.wav", 8000, 1, 800, |_, _| 0.1);
        let (tx, rx) = crossbeam_channel::unbounded();
        let me = std::thread::current().id();
        let tx2 = tx.clone();
        open_async(p, 0.0, None, move |r| {
            let _ = tx2.send((r.map(|d| d.info().sample_rate).map_err(|e| format!("{e:#}")), std::thread::current().id()));
        });
        let (r, tid) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(r, Ok(8000));
        assert_ne!(tid, me, "the open must not run on the calling thread");
        // missing file → Err with the typed cause
        let tx2 = tx.clone();
        open_async(dir.join("nope.flac"), 0.0, None, move |r| {
            let kind = r.as_ref().err().and_then(crate::decode::source_error_kind);
            let _ = tx2.send((r.map(|_| 0).map_err(|_| format!("{kind:?}")), std::thread::current().id()));
        });
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)).unwrap().0, Err("Some(NotFound)".into()));
        // a decoder that panics while opening → Err, the thread (and the caller) survive
        crate::decode::register_decoder_scheme("panicopen:", std::sync::Arc::new(|_, _, _| panic!("boom in open")));
        open_async(PathBuf::from("panicopen:x"), 0.0, None, move |r| {
            let _ = tx.send((r.map(|_| 0).map_err(|e| format!("{e:#}")), std::thread::current().id()));
        });
        let (r, _) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(r.unwrap_err().contains("boom in open"));
    }
}
