//! Minimal file logger → `data/riff.log` (portable; rotated to `riff.log.1` at 2 MB on start and
//! whenever one session writes more than [`ROTATE_BYTES`]). Info and up for Riff's own crates,
//! warnings and up for dependencies. Debug builds also print to stderr. Lines carry milliseconds
//! since process start, so the log doubles as a startup timeline (`startup:` lines).
//!
//! Panics are written here too ([`write_raw`], called by the hook in `recover.rs`): the release
//! build has no console, so without this a panic would leave no trace at all.

use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

static START: OnceLock<Instant> = OnceLock::new();
static LOGGER: OnceLock<&'static FileLog> = OnceLock::new();

/// Rotate at start when the file is bigger than this …
const START_ROTATE_BYTES: u64 = 2 << 20;
/// … and at run time once this much was written (a damaged file on repeat can log megabytes).
const ROTATE_BYTES: u64 = 8 << 20;

struct Sink {
    file: Option<std::fs::File>,
    path: PathBuf,
    written: u64,
}

impl Sink {
    fn write(&mut self, bytes: &[u8]) {
        if self.written > ROTATE_BYTES {
            self.rotate();
        }
        if let Some(f) = self.file.as_mut() {
            if f.write_all(bytes).is_ok() {
                self.written += bytes.len() as u64;
            }
        }
    }

    /// `riff.log` → `riff.log.1` (replacing the previous one) and start a fresh file.
    fn rotate(&mut self) {
        self.file = None; // close before renaming
        let _ = std::fs::rename(&self.path, self.path.with_extension("log.1"));
        self.file = std::fs::OpenOptions::new().create(true).append(true).open(&self.path).ok();
        self.written = 0;
    }
}

struct FileLog {
    sink: Mutex<Sink>,
}

impl log::Log for FileLog {
    fn enabled(&self, m: &log::Metadata) -> bool {
        let ours = m.target().starts_with("riff");
        m.level() <= if ours { log::Level::Info } else { log::Level::Warn }
    }

    fn log(&self, r: &log::Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let line = format!("{:>8} {:<5} {}: {}\n", since_start_ms(), r.level(), r.target(), r.args());
        if cfg!(debug_assertions) {
            eprint!("{line}");
        }
        self.sink.lock().write(line.as_bytes());
    }

    fn flush(&self) {
        if let Some(f) = self.sink.lock().file.as_mut() {
            let _ = f.flush();
        }
    }
}

/// Milliseconds since `init` (≈ process start).
pub fn since_start_ms() -> u128 {
    START.get_or_init(Instant::now).elapsed().as_millis()
}

/// `rotate`: false in a second launch that will only hand its arguments to the running instance —
/// renaming the file under the instance that is still writing it would split its log.
pub fn init(rotate: bool) {
    START.get_or_init(Instant::now);
    let dir = riff_core::paths::data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("riff.log");
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let mut written = size;
    if rotate && size > START_ROTATE_BYTES {
        let _ = std::fs::rename(&path, dir.join("riff.log.1"));
        written = 0;
    }
    let file = std::fs::OpenOptions::new().create(true).append(true).open(&path).ok();
    let logger: &'static FileLog = Box::leak(Box::new(FileLog { sink: Mutex::new(Sink { file, path, written }) }));
    let _ = LOGGER.set(logger);
    if log::set_logger(logger).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
    log::info!("---- Riff {} started (data: {})", env!("CARGO_PKG_VERSION"), dir.display());
}

/// Write `text` to the log as it is (no level filter) and push it to disk. Safe to call from a
/// panic hook: never blocks for long (the panicking thread may hold the log lock) and never panics.
pub fn write_raw(text: &str) {
    let Some(l) = LOGGER.get() else { return };
    let Some(mut sink) = l.sink.try_lock_for(Duration::from_millis(300)) else { return };
    sink.write(text.as_bytes());
    if !text.ends_with('\n') {
        sink.write(b"\n");
    }
    if let Some(f) = sink.file.as_mut() {
        let _ = f.flush();
        let _ = f.sync_data();
    }
}

/// Flush + fsync the log (orderly shutdown).
pub fn flush() {
    let Some(l) = LOGGER.get() else { return };
    if let Some(mut sink) = l.sink.try_lock_for(Duration::from_millis(300)) {
        if let Some(f) = sink.file.as_mut() {
            let _ = f.flush();
            let _ = f.sync_data();
        }
    }
}
