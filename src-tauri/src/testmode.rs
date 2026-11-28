//! E2E test mode — a second, isolated Riff instance that scripts can drive over CDP
//! (`scripts/e2e/`, AGENTS.md §5 «E2E (real app)»). Everything is selected by environment
//! variables so the shipped binary behaves exactly as before when they are absent.
//!
//!   RIFF_TEST_MODE=1     no single-instance plugin, no tray, no SMTC, no F2K import, no folder
//!                        watcher, no automatic background analysis, no window.json, window title
//!                        «Riff [TEST]», the window stays hidden (WebView2 still renders, so CDP
//!                        screenshots work) and `window.__RIFF_TEST_MODE__` is set in the page.
//!   RIFF_DATA_DIR=<dir>  REQUIRED in test mode and must not be inside a `release` folder — the
//!                        user's live instance lives in `release/Riff/` and must never be touched.
//!   RIFF_AUDIO=null      Null output backend paced at real time (no audio device is opened).
//!                        Test mode defaults to it; `RIFF_AUDIO=device` opts back into WASAPI.
//!   RIFF_TEST_ANALYZE=1  keep the automatic background loudness/spectrum analysis.
//!   RIFF_TEST_SHOW=1     show the window (without activating it) for visual debugging.

use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

fn flag(name: &str) -> bool {
    std::env::var(name).is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

pub fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| flag("RIFF_TEST_MODE"))
}

/// Automatic background analysis (after scans) runs? Always outside test mode.
pub fn analyze() -> bool {
    !enabled() || flag("RIFF_TEST_ANALYZE")
}

pub fn show_window() -> bool {
    flag("RIFF_TEST_SHOW")
}

/// Null output instead of the real device? (`RIFF_AUDIO=null`; the default in test mode.)
pub fn null_audio() -> bool {
    match std::env::var("RIFF_AUDIO") {
        Ok(v) if v.eq_ignore_ascii_case("null") => true,
        Ok(v) if v.eq_ignore_ascii_case("device") => false,
        _ => enabled(),
    }
}

/// The engine backend for this process.
pub fn output_backend() -> riff_engine::OutputBackend {
    if null_audio() {
        log::info!("audio: null output (real-time paced, no device)");
        riff_engine::OutputBackend::Null(riff_engine::NullConfig { speed: 1.0, ..Default::default() })
    } else {
        Default::default()
    }
}

/// Why a data dir is not acceptable for a test instance (`None` = fine).
fn data_dir_problem(dir: Option<&Path>, exe_dir: Option<&Path>) -> Option<String> {
    let Some(dir) = dir else { return Some("RIFF_DATA_DIR is not set".into()) };
    if dir.as_os_str().is_empty() {
        return Some("RIFF_DATA_DIR is empty".into());
    }
    // resolve symlinks/`..` when the dir exists; otherwise judge the absolute path as written
    let abs: PathBuf = std::fs::canonicalize(dir).or_else(|_| std::path::absolute(dir)).unwrap_or_else(|_| dir.to_path_buf());
    let in_release = abs.components().any(|c| matches!(c, Component::Normal(n) if n.to_string_lossy().eq_ignore_ascii_case("release")));
    if in_release {
        return Some(format!("RIFF_DATA_DIR points inside a release folder ({})", abs.display()));
    }
    // the portable default (<exe dir>/data) is what a non-test instance of this exe would use
    if let Some(exe_dir) = exe_dir {
        let live = std::fs::canonicalize(exe_dir.join("data")).unwrap_or_else(|_| exe_dir.join("data"));
        if live == abs {
            return Some(format!("RIFF_DATA_DIR is this exe's own data folder ({})", abs.display()));
        }
    }
    None
}

/// Call first in `run()`: a test instance without its own data dir must not start at all.
pub fn guard() {
    if !enabled() {
        return;
    }
    let dir = std::env::var_os("RIFF_DATA_DIR").map(PathBuf::from);
    let exe = std::env::current_exe().ok();
    if let Some(why) = data_dir_problem(dir.as_deref(), exe.as_deref().and_then(Path::parent)) {
        eprintln!("Riff test mode refused to start: {why}");
        std::process::exit(2);
    }
}

/// Test instances are never shown by the UI (no focus stealing): either stay hidden — WebView2
/// keeps rendering, CDP screenshots work — or, with RIFF_TEST_SHOW=1, appear without activation.
pub fn setup_window(w: &tauri::WebviewWindow) {
    let _ = w.set_title("Riff [TEST]");
    #[cfg(windows)]
    if show_window() {
        #[link(name = "user32")]
        extern "system" {
            fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        }
        const SW_SHOWNOACTIVATE: i32 = 4;
        if let Some(h) = crate::window::hwnd(w) {
            unsafe {
                ShowWindow(h, SW_SHOWNOACTIVATE);
            }
        }
    }
}

/// Page marker: main.tsx exposes `window.__riffTest` (stores, api, actions) only when it is set.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("riff-test").js_init_script("window.__RIFF_TEST_MODE__ = true;".to_string()).build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_data_dir_must_be_isolated() {
        let p = |s: &str| data_dir_problem(Some(Path::new(s)), Some(Path::new(r"C:\x\target\e2e\e2e")));
        assert!(data_dir_problem(None, None).is_some(), "unset");
        assert!(p("").is_some(), "empty");
        assert!(p(r"C:\VibePrograms\Riff\release\Riff\data").is_some(), "live dir");
        assert!(p(r"C:\VibePrograms\Riff\Release\Riff\data\sub").is_some(), "inside, any case");
        assert!(p(r"C:\x\target\e2e\e2e\data").is_some(), "exe's own data dir");
        assert!(p(r"C:\VibePrograms\Riff\.e2e\data-1").is_none());
    }
}
