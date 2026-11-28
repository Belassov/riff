//! Filesystem watcher on the library roots (notify + notify-debouncer-mini, 2 s debounce).
//!
//! `watch_roots` reports batches of relevant changed paths (audio / .cue / images / folders);
//! `Library::watch` runs an incremental scan for each batch and hands the report to a callback
//! (the Tauri glue then emits `library:changed`). Dropping the returned `RootWatcher` stops it:
//! no new scan starts, a scan in flight on the watcher thread is cancelled (it writes nothing).
//!
//! Scans are coalesced: after a scan the next one waits for a quiet gap of at least
//! [`MIN_GAP`] and four times the duration of the last scan (capped at [`MAX_GAP`]). Events that
//! arrive meanwhile are folded into one batch, so a long copy into the library costs a handful
//! of scans instead of one full walk every two seconds.

use crate::{Library, ScanCancelled, ScanReport};
use anyhow::Result;
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, DebouncedEventBatch, Debouncer};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Shortest pause between two watcher-triggered scans.
pub const MIN_GAP: Duration = Duration::from_secs(3);
/// Longest pause between two watcher-triggered scans.
pub const MAX_GAP: Duration = Duration::from_secs(60);

pub struct RootWatcher {
    stop: Arc<AtomicBool>,
    _debouncer: Debouncer<RecommendedWatcher>,
}

impl Drop for RootWatcher {
    fn drop(&mut self) {
        // seen by the callback (no new scan, the waiting loop ends) and by a scan in flight
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn relevant(p: &Path) -> bool {
    let ext = crate::util::ext_lower(p);
    ext.is_empty() || ext == "cue" || crate::util::AUDIO_EXTS.contains(&ext.as_str()) || crate::util::IMAGE_EXTS.contains(&ext.as_str())
}

/// Watch `roots` recursively. `on_change` gets the changed paths (empty vec = "rescan all",
/// sent when the OS reports lost events).
pub fn watch_roots(roots: &[String], debounce: Duration, on_change: impl FnMut(Vec<PathBuf>) + Send + 'static) -> Result<RootWatcher> {
    watch_roots_stoppable(roots, debounce, Arc::new(AtomicBool::new(false)), on_change)
}

fn watch_roots_stoppable(
    roots: &[String],
    debounce: Duration,
    stop: Arc<AtomicBool>,
    mut on_change: impl FnMut(Vec<PathBuf>) + Send + 'static,
) -> Result<RootWatcher> {
    let stopped = stop.clone();
    let mut d = new_debouncer(debounce, move |res: DebounceEventResult| {
        if stopped.load(Ordering::SeqCst) {
            return;
        }
        match res {
            Ok(DebouncedEventBatch::Events(evs)) => {
                let paths: Vec<PathBuf> = evs.into_iter().map(|e| e.path).filter(|p| relevant(p)).collect();
                if !paths.is_empty() {
                    on_change(paths);
                }
            }
            Ok(DebouncedEventBatch::Rescan) => on_change(vec![]),
            Ok(_) => on_change(vec![]),
            Err(e) => log::warn!("watcher error: {e:?}"),
        }
    })?;
    for r in roots {
        if Path::new(r).is_dir() {
            if let Err(e) = d.watcher().watch(Path::new(r), RecursiveMode::Recursive) {
                log::warn!("cannot watch {r}: {e}");
            }
        }
    }
    Ok(RootWatcher { stop, _debouncer: d })
}

/// Pause before the next watcher scan, given how long the last one took.
pub fn gap_after(last_scan: Duration) -> Duration {
    (last_scan * 4).clamp(MIN_GAP, MAX_GAP)
}

impl Library {
    /// Watch the current roots; every debounced batch triggers an incremental scan whose result
    /// is passed to `on_scanned` (see the module docs for the coalescing). Re-create the watcher
    /// after `set_roots`.
    pub fn watch(self: &Arc<Self>, on_scanned: impl Fn(Result<ScanReport>) + Send + 'static) -> Result<RootWatcher> {
        self.watch_with_gap(None, on_scanned)
    }

    /// [`Library::watch`] with a fixed pause between scans (tests).
    #[doc(hidden)]
    pub fn watch_with_gap(self: &Arc<Self>, gap: Option<Duration>, on_scanned: impl Fn(Result<ScanReport>) + Send + 'static) -> Result<RootWatcher> {
        let roots = self.roots()?;
        let lib = Arc::downgrade(self);
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        // the first batch scans at once; later ones wait out the gap
        let mut not_before = Instant::now();
        watch_roots_stoppable(&roots, Duration::from_secs(2), stop, move |_paths| {
            // wait in small slices: dropping the watcher must not have to sit out the gap
            while Instant::now() < not_before {
                if stopped.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let Some(lib) = lib.upgrade() else { return };
            let t = Instant::now();
            let res = lib.roots().and_then(|roots| lib.scan_cancellable(&roots, false, |_| {}, Some(&stopped)));
            not_before = Instant::now() + gap.unwrap_or_else(|| gap_after(t.elapsed()));
            if res.as_ref().is_err_and(|e| e.downcast_ref::<ScanCancelled>().is_some()) {
                return; // the watcher was dropped (or the scan cancelled): nothing changed
            }
            on_scanned(res);
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gaps() {
        assert_eq!(gap_after(Duration::from_millis(250)), MIN_GAP);
        assert_eq!(gap_after(Duration::from_secs(5)), Duration::from_secs(20));
        assert_eq!(gap_after(Duration::from_secs(600)), MAX_GAP);
    }
}
