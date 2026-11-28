//! Window-level commands: theme chrome, mini mode, Explorer, folder picker, UI-state persistence.

use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, Size, WebviewWindow};

/// Full-window geometry saved while in mini mode (`Some` = mini mode active).
#[derive(Default)]
pub struct MiniState(pub Mutex<Option<WindowGeom>>);

/// Mini player size (logical px). The UI may pass another size to `set_mini_mode`.
pub const MINI_W: f64 = 400.0;
pub const MINI_H: f64 = 330.0;
/// Normal window minimum size (logical px) — keep in sync with tauri.conf.json.
pub const MAIN_MIN_W: f64 = 480.0;
pub const MAIN_MIN_H: f64 = 420.0;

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

fn current_geom(w: &WebviewWindow) -> Option<WindowGeom> {
    let pos = w.outer_position().ok()?;
    let size = w.inner_size().ok()?;
    let maximized = w.is_maximized().unwrap_or(false);
    Some(WindowGeom { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized, ..Default::default() })
}

fn monitors_of(w: &WebviewWindow) -> Vec<(i32, i32, u32, u32)> {
    w.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| (m.position().x, m.position().y, m.size().width, m.size().height))
        .collect()
}

/// Mini player: frameless, always on top, fixed size (default `MINI_W`x`MINI_H` logical, or
/// `width`/`height`), Win11 rounded corners, placed where it was last time (window.json
/// `miniX`/`miniY`). Leaving restores decorations, size, position and the maximized state.
/// Dragging is done by the UI (`getCurrentWindow().startDragging()` on pointerdown).
#[tauri::command]
pub fn set_mini_mode(
    window: WebviewWindow,
    state: tauri::State<MiniState>,
    on: bool,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    let mut saved = state.0.lock().map_err(|e| e.to_string())?;
    if on {
        let mw = width.unwrap_or(MINI_W).clamp(200.0, 1200.0);
        let mh = height.unwrap_or(MINI_H).clamp(120.0, 1200.0);
        let first = saved.is_none();
        if first {
            *saved = current_geom(&window);
        }
        let _ = window.unmaximize();
        let _ = window.set_decorations(false);
        let _ = window.set_resizable(false);
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(mw, mh))));
        let _ = window.set_size(Size::Logical(LogicalSize::new(mw, mh)));
        let _ = window.set_always_on_top(true);
        if let Some(h) = hwnd(&window) {
            crate::os::chrome::set_round_corners(h, true);
        }
        if first {
            let pos = read_window_file().and_then(|g| g.mini_x.zip(g.mini_y));
            if let Some((x, y)) = pos {
                let (pw, ph) = window.inner_size().map(|s| (s.width, s.height)).unwrap_or((400, 330));
                let probe = WindowGeom { x, y, width: pw, height: ph, ..Default::default() };
                if geom_on_screen(&probe, &monitors_of(&window)) {
                    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                }
            }
        }
    } else {
        let Some(full) = saved.take() else { return Ok(()) };
        if let Ok(p) = window.outer_position() {
            update_window_file(|g| {
                g.mini_x = Some(p.x);
                g.mini_y = Some(p.y);
            });
        }
        let _ = window.set_always_on_top(false);
        if let Some(h) = hwnd(&window) {
            crate::os::chrome::set_round_corners(h, false);
        }
        let _ = window.set_decorations(true);
        let _ = window.set_resizable(true);
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(MAIN_MIN_W, MAIN_MIN_H))));
        let _ = window.set_size(tauri::PhysicalSize::new(full.width, full.height));
        let _ = window.set_position(tauri::PhysicalPosition::new(full.x, full.y));
        if full.maximized {
            let _ = window.maximize();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // explorer parses its own command line: the path must be quoted (commas, spaces) and
        // passed raw; `"` cannot occur in Windows paths. A missing file → open the nearest folder.
        let p = std::path::Path::new(&path);
        let arg = if p.exists() {
            format!("/select,\"{}\"", path.replace('/', "\\"))
        } else {
            let dir = p.ancestors().skip(1).find(|d| d.is_dir()).ok_or("path not found")?;
            format!("\"{}\"", dir.display())
        };
        std::process::Command::new("explorer.exe").raw_arg(arg).spawn().map(|_| ()).map_err(|e| e.to_string())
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
    static FIRST: std::sync::Once = std::sync::Once::new();
    FIRST.call_once(|| log::info!("startup: UI script running (first load_ui_state)"));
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

/// Main window geometry persisted in `data/window.json` (portable — not the OS config dir).
/// Physical pixels: restoring on the same monitor is exact; a position that is no longer on any
/// monitor (unplugged screen) is ignored and the window keeps the default centred placement.
#[derive(Debug, Clone, Copy, PartialEq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowGeom {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    /// Last mini player position (physical px).
    pub mini_x: Option<i32>,
    pub mini_y: Option<i32>,
}

fn window_file() -> std::path::PathBuf {
    riff_core::paths::data_dir().join("window.json")
}

fn read_window_file() -> Option<WindowGeom> {
    std::fs::read(window_file()).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

fn update_window_file(f: impl FnOnce(&mut WindowGeom)) {
    if crate::testmode::enabled() {
        return; // test instances never persist window geometry
    }
    let prev = read_window_file();
    let mut g = prev.unwrap_or_default();
    f(&mut g);
    if prev != Some(g) {
        if let Ok(b) = serde_json::to_vec(&g) {
            let _ = write_atomic(&window_file(), &b);
        }
    }
}

/// Is a visible chunk (≥ 120×80 px) of `g` on one of the monitors `(x, y, w, h)`?
pub fn geom_on_screen(g: &WindowGeom, monitors: &[(i32, i32, u32, u32)]) -> bool {
    g.width >= 200
        && g.height >= 150
        && monitors.iter().any(|&(mx, my, mw, mh)| {
            let ix = (g.x + g.width as i32).min(mx + mw as i32) - g.x.max(mx);
            let iy = (g.y + g.height as i32).min(my + mh as i32) - g.y.max(my);
            ix >= 120 && iy >= 80
        })
}

/// Apply the saved geometry (call while the window is still hidden).
pub fn restore_window_geom(w: &WebviewWindow) {
    let Some(g) = read_window_file() else { return };
    if !geom_on_screen(&g, &monitors_of(w)) {
        log::info!("window.json geometry off-screen, ignored: {g:?}");
        return;
    }
    let _ = w.set_size(tauri::PhysicalSize::new(g.width, g.height));
    let _ = w.set_position(tauri::PhysicalPosition::new(g.x, g.y));
    if g.maximized {
        // hidden window: tao only records the flag and maximizes when it is shown (no flash)
        let _ = w.maximize();
    }
}

/// Save the geometry (on close / exit). In mini mode the full-window geometry saved when mini
/// was entered is written (plus the mini position); skipped while minimized; when maximized only
/// the flag changes, so un-maximizing next time restores the normal size.
pub fn save_window_geom(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    if w.is_minimized().unwrap_or(false) {
        return;
    }
    let mini = app.state::<MiniState>().0.lock().ok().and_then(|g| *g);
    let cur = current_geom(&w);
    update_window_file(|g| {
        let normal = match mini {
            Some(full) => {
                if let Some(c) = cur {
                    (g.mini_x, g.mini_y) = (Some(c.x), Some(c.y));
                }
                Some(full)
            }
            None => cur,
        };
        if let Some(n) = normal {
            if n.maximized && g.width > 0 {
                g.maximized = true; // keep the normal (restored) size from last time
            } else {
                (g.x, g.y, g.width, g.height, g.maximized) = (n.x, n.y, n.width, n.height, n.maximized);
            }
        }
    });
}

/// Bring the main window to front (tray click, second instance).
pub fn focus_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn geometry_must_be_on_a_monitor() {
        let mons = [(0, 0, 2560, 1440), (2560, 0, 1920, 1080)];
        let g = |x, y, w, h| WindowGeom { x, y, width: w, height: h, ..Default::default() };
        assert!(geom_on_screen(&g(100, 100, 1440, 900), &mons));
        assert!(geom_on_screen(&g(3000, 100, 1200, 800), &mons), "second monitor");
        assert!(!geom_on_screen(&g(5000, 100, 1200, 800), &mons), "unplugged monitor");
        assert!(!geom_on_screen(&g(-1400, -850, 1440, 900), &mons), "only a sliver visible");
        assert!(!geom_on_screen(&g(10, 10, 50, 50), &mons), "degenerate size");
        assert!(!geom_on_screen(&g(10, 10, 1440, 900), &[]));
    }
}
