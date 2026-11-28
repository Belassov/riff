//! Portable data layout. Everything user-specific lives in `<exe dir>/data/` (or `$RIFF_DATA_DIR`).
//! In `tauri dev` the exe lives in target/, so dev builds use `<repo>/data/` via RIFF_DATA_DIR set by the app.
//!
//! data/
//!   library.sqlite      tracks, albums, playlists, stats, waveform cache
//!   ui.json             UI settings blob (theme, layout …)
//!   audio.json          AudioSettings + EqState + last PlayerState (session restore)
//!   covers/             cached cover thumbnails (webp/jpg) keyed by cover key + size
//!   custom_covers/      optional stylized covers imported from F2K (album_covers/, artist_covers/)
//!   headphones/         AutoEQ index cache (index.md) + downloaded headphone profiles (profiles/*.json)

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
