//! Portable data layout. Everything user-specific lives in `<exe dir>/data/` (or `$RIFF_DATA_DIR`).
//! In `tauri dev` the exe lives in target/, so dev builds use `<repo>/data/` via RIFF_DATA_DIR set by the app.
//!
//! data/                                                        (growth bound)
//!   library.sqlite      tracks, albums, playlists, stats, listening history, waveform cache
//!     -wal / -shm       SQLite write-ahead log                 (≈ 4 MB, folded in on exit)
//!     .pre-v<N>-<ts>.bak  copy made before a schema migration  (newest 3 kept)
//!     .bad-<ts>         unreadable database moved aside from the startup error screen (user action)
//!   ui.json             UI settings blob (theme, layout …)
//!   audio.json          AudioSettings + EqState + headphones + last PlayerState (session restore)
//!   window.json         main window geometry + mini player position
//!   system.json         Windows integration settings (written once one of them is changed)
//!     *.json.bak / *.json.corrupt-<ts>   previous version / unreadable file kept aside (1 / 3 per file)
//!   riff.log, riff.log.1  log incl. panics                     (≈ 8 MB each, rotated)
//!   covers/             cached cover thumbnails (jpg) keyed by cover key + size (pruned after scans);
//!                       covers/custom/ = masters of custom covers, covers/spotify/ = Spotify images
//!   custom_covers/      optional stylized covers imported from F2K (album_covers/, artist_covers/)
//!   headphones/         AutoEQ index cache (index.md) + downloaded headphone profiles (profiles/*.json)
//!   toast/              app icon + the current cover for track notifications (2 files)
//!   spotify/            login, id map, list cache, audio cache (≤ 1 GB) — only when the section is on

use std::path::PathBuf;

pub fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("RIFF_DATA_DIR") {
        return PathBuf::from(d);
    }
    let exe = std::env::current_exe().ok();
    let base = exe.as_ref().and_then(|p| p.parent()).map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    base.join("data")
}

pub fn ensure_data_dir() -> std::io::Result<PathBuf> {
    let d = data_dir();
    std::fs::create_dir_all(d.join("covers"))?;
    Ok(d)
}

pub fn library_db() -> PathBuf { data_dir().join("library.sqlite") }
pub fn ui_state_file() -> PathBuf { data_dir().join("ui.json") }
pub fn audio_state_file() -> PathBuf { data_dir().join("audio.json") }
pub fn covers_cache_dir() -> PathBuf { data_dir().join("covers") }
pub fn custom_covers_dir() -> PathBuf { data_dir().join("custom_covers") }
/// Headphone correction: AutoEQ index cache + downloaded profiles.
pub fn headphones_dir() -> PathBuf { data_dir().join("headphones") }
