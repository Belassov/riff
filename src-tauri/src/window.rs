//! Window-level commands: theme chrome, mini mode, Explorer, folder picker, UI-state persistence.

use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, Size, WebviewWindow};

/// Saved full-window geometry while in mini mode.
#[derive(Default)]
pub struct MiniState(pub Mutex<Option<(f64, f64, bool)>>);

pub const MINI_W: f64 = 400.0;
pub const MINI_H: f64 = 330.0;

pub fn hwnd(w: &WebviewWindow) -> Option<isize> {
    #[cfg(windows)]
    {
        w.hwnd().ok().map(|h| h.0 as isize)
    }
    #[cfg(not(windows))]
    {
        let _ = w;
        None
    }
}

#[tauri::command]
pub fn set_window_chrome(window: WebviewWindow, chrome: serde_json::Value) {
    let s = |k: &str| chrome.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let dark = chrome.get("dark").and_then(|v| v.as_bool()).unwrap_or(true);
    if let Some(h) = hwnd(&window) {
        crate::os::chrome::set_window_chrome(h, &s("caption"), &s("text"), &s("border"), dark);
    }
}

#[tauri::command]
pub fn set_mini_mode(window: WebviewWindow, state: tauri::State<MiniState>, on: bool) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let mut saved = state.0.lock().unwrap();
    if on {
        if saved.is_none() {
            let sz = window.inner_size().map_err(|e| e.to_string())?.to_logical::<f64>(scale);
            let max = window.is_maximized().unwrap_or(false);
            *saved = Some((sz.width, sz.height, max));
        }
        let _ = window.unmaximize();
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(MINI_W, MINI_H))));
        let _ = window.set_size(Size::Logical(LogicalSize::new(MINI_W, MINI_H)));
        let _ = window.set_resizable(false);
        let _ = window.set_always_on_top(true);
    } else {
        let _ = window.set_always_on_top(false);
        let _ = window.set_resizable(true);
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(480.0, 420.0))));
        if let Some((w, h, max)) = saved.take() {
            let _ = window.set_size(Size::Logical(LogicalSize::new(w, h)));
            if max {
                let _ = window.maximize();
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", path))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Ok(())
    }
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p.map(|p| p.to_string()));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.ok().flatten()
}

#[tauri::command]
pub fn load_ui_state() -> Option<serde_json::Value> {
    let p = riff_core::paths::ui_state_file();
    std::fs::read(&p).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

#[tauri::command]
pub fn save_ui_state(state: serde_json::Value) -> Result<(), String> {
    write_atomic(&riff_core::paths::ui_state_file(), &serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// Write via temp file + rename so a crash never leaves a half-written settings file.
pub fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

/// Bring the main window to front (tray click, second instance).
pub fn focus_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}
