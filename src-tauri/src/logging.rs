//! Minimal file logger → `data/riff.log` (portable; rotated to `riff.log.1` at 2 MB on start).
//! Info and up for Riff's own crates, warnings and up for dependencies. Debug builds also print
//! to stderr. Lines carry milliseconds since process start, so the log doubles as a startup
//! timeline (`startup:` lines).

use std::io::Write;
use std::sync::OnceLock;
use std::time::Instant;

use parking_lot::Mutex;

static START: OnceLock<Instant> = OnceLock::new();

struct FileLog {
    file: Mutex<Option<std::fs::File>>,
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
        if let Some(f) = self.file.lock().as_mut() {
            let _ = f.write_all(line.as_bytes());
        }
    }

    fn flush(&self) {
        if let Some(f) = self.file.lock().as_mut() {
            let _ = f.flush();
        }
    }
}

/// Milliseconds since `init` (≈ process start).
pub fn since_start_ms() -> u128 {
    START.get_or_init(Instant::now).elapsed().as_millis()
}

pub fn init() {
    START.get_or_init(Instant::now);
    let dir = riff_core::paths::data_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("riff.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 2 << 20) {
        let _ = std::fs::rename(&path, dir.join("riff.log.1"));
    }
    let file = std::fs::OpenOptions::new().create(true).append(true).open(&path).ok();
    let logger: &'static FileLog = Box::leak(Box::new(FileLog { file: Mutex::new(file) }));
    if log::set_logger(logger).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
    log::info!("---- Riff {} started (data: {})", env!("CARGO_PKG_VERSION"), dir.display());
}
