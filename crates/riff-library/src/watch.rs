//! Filesystem watcher on the library roots (notify + notify-debouncer-mini, 2 s debounce).
//!
//! `watch_roots` reports batches of relevant changed paths (audio / .cue / images / folders);
//! `Library::watch` runs an incremental scan for each batch and hands the report to a callback
//! (the Tauri glue then emits `library:changed`). Dropping the returned `RootWatcher` stops it.

use crate::{Library, ScanReport};
use anyhow::Result;
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, DebouncedEventBatch, Debouncer};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub struct RootWatcher {
    _debouncer: Debouncer<RecommendedWatcher>,
}

fn relevant(p: &Path) -> bool {
    let ext = crate::util::ext_lower(p);
    ext.is_empty() || ext == "cue" || crate::util::AUDIO_EXTS.contains(&ext.as_str()) || crate::util::IMAGE_EXTS.contains(&ext.as_str())
}

/// Watch `roots` recursively. `on_change` gets the changed paths (empty vec = "rescan all",
/// sent when the OS reports lost events).
pub fn watch_roots(roots: &[String], debounce: Duration, mut on_change: impl FnMut(Vec<PathBuf>) + Send + 'static) -> Result<RootWatcher> {
    let mut d = new_debouncer(debounce, move |res: DebounceEventResult| match res {
        Ok(DebouncedEventBatch::Events(evs)) => {
            let paths: Vec<PathBuf> = evs.into_iter().map(|e| e.path).filter(|p| relevant(p)).collect();
            if !paths.is_empty() {
                on_change(paths);
            }
        }
        Ok(DebouncedEventBatch::Rescan) => on_change(vec![]),
        Ok(_) => on_change(vec![]),
        Err(e) => log::warn!("watcher error: {e:?}"),
    })?;
    for r in roots {
        if Path::new(r).is_dir() {
            if let Err(e) = d.watcher().watch(Path::new(r), RecursiveMode::Recursive) {
                log::warn!("cannot watch {r}: {e}");
            }
        }
    }
    Ok(RootWatcher { _debouncer: d })
}

impl Library {
    /// Watch the current roots; every debounced batch triggers an incremental scan whose result
    /// is passed to `on_scanned`. Re-create the watcher after `set_roots`.
    pub fn watch(self: &Arc<Self>, on_scanned: impl Fn(Result<ScanReport>) + Send + 'static) -> Result<RootWatcher> {
        let roots = self.roots()?;
        let lib = Arc::downgrade(self);
        watch_roots(&roots, Duration::from_secs(2), move |_paths| {
            if let Some(lib) = lib.upgrade() {
                on_scanned(lib.rescan(false, |_| {}));
            }
        })
    }
}
