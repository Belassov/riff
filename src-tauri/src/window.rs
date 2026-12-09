//! Window-level commands: theme chrome, mini mode, Explorer, folder picker, UI-state persistence.

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, Size, WebviewWindow};

/// Full-window geometry saved while in mini mode (`Some` = mini mode active).
#[derive(Default)]
pub struct MiniState(pub Mutex<Option<WindowGeom>>);

/// Default card size (logical px). The UI passes the selected variant's size to `set_mini_mode`.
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
        let mh = height.unwrap_or(MINI_H).clamp(88.0, 1200.0);
        let first = saved.is_none();
        if first {
            *saved = current_geom(&window);
            let _ = window.unmaximize();
            let _ = window.set_decorations(false);
            let _ = window.set_resizable(false);
        }
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(mw, mh))));
        let _ = window.set_size(Size::Logical(LogicalSize::new(mw, mh)));
        if first {
            let _ = window.set_always_on_top(true);
            if let Some(h) = hwnd(&window) {
                crate::os::chrome::set_round_corners(h, true);
            }
            let pos = read_window_file().and_then(|g| g.mini_x.zip(g.mini_y));
            if let (Some((x, y)), Ok(size)) = (pos, window.inner_size()) {
                let probe = WindowGeom { x, y, width: size.width, height: size.height, ..Default::default() };
                if visible_on_monitor(&probe, &monitors_of(&window)) {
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

/// What Explorer is asked to show for `path`: the file itself (selected) when it exists, else the
/// nearest existing folder above it (a track whose file is gone → the folder it was in).
/// Only absolute paths without characters that could break out of the quoted argument; Explorer
/// is only ever handed a path that exists.
#[derive(Debug, PartialEq)]
pub enum Reveal {
    Select(std::path::PathBuf),
    Open(std::path::PathBuf),
}

pub fn reveal_target(path: &str) -> Result<Reveal, String> {
    let p = std::path::Path::new(path);
    if path.is_empty() || !p.is_absolute() || path.chars().any(|c| c == '"' || c.is_control()) {
        return Err(path_missing());
    }
    let p = crate::paths_guard::normalize(p);
    if p.exists() {
        return Ok(Reveal::Select(p));
    }
    p.ancestors().skip(1).find(|d| d.is_dir()).map(|d| Reveal::Open(d.to_path_buf())).ok_or_else(path_missing)
}

fn path_missing() -> String {
    riff_core::i18n::tr("reveal.pathMissing", "path not found")
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    let target = reveal_target(&path)?;
    if crate::testmode::enabled() {
        log::info!("test mode: reveal_in_explorer({target:?}) skipped"); // no Explorer window on the user's desktop
        return Ok(());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // explorer parses its own command line: the path must be quoted (commas, spaces) and
        // passed raw; `"` cannot occur in Windows paths (and was refused above).
        let arg = match target {
            Reveal::Select(p) => format!("/select,\"{}\"", p.display()),
            Reveal::Open(d) => format!("\"{}\"", d.display()),
        };
        std::process::Command::new("explorer.exe").raw_arg(arg).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = target;
        Ok(())
    }
}

/// Native «Сохранить как» dialog for a playlist export → the chosen path, `None` = cancelled.
/// Starts in Documents (never in a music folder: `export_playlist` refuses library roots anyway).
/// Test instances answer from `RIFF_TEST_PICK_SAVE` (no dialog on the user's desktop).
#[tauri::command]
pub async fn pick_save_path(app: AppHandle, default_name: String) -> Option<String> {
    if crate::testmode::enabled() {
        return crate::testmode::dialog_answer("RIFF_TEST_PICK_SAVE");
    }
    use tauri_plugin_dialog::DialogExt;
    // a file name only — never a path from the webview
    let name: String = default_name.chars().map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { '_' } else { c }).take(120).collect();
    let name = if name.trim().is_empty() { "playlist.m3u8".to_string() } else { name };
    let mut dlg = app
        .dialog()
        .file()
        .set_title(riff_core::i18n::tr("export.dialogTitle", "Export playlist"))
        .set_file_name(name)
        .add_filter(riff_core::i18n::tr("export.filterName", "M3U8 playlist"), &["m3u8", "m3u"]);
    if let Ok(docs) = app.path().document_dir() {
        dlg = dlg.set_directory(docs);
    }
    let (tx, rx) = std::sync::mpsc::channel();
    dlg.save_file(move |p| {
        let _ = tx.send(p.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.ok().flatten()
}

// Interface zoom («Масштаб интерфейса», src/lib/zoom.ts) needs no command here: the UI calls the
// webview's own `setZoom` (capability `core:webview:allow-set-webview-zoom`). The browser's zoom
// keys / Ctrl+wheel / pinch are switched off in os/webview.rs, so that is the only way the
// factor changes — the programmatic zoom keeps working with the zoom control disabled.

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Option<String> {
    if crate::testmode::enabled() {
        return crate::testmode::dialog_answer("RIFF_TEST_PICK_FOLDER"); // no native dialog in a test instance
    }
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p.map(|p| p.to_string()));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.ok().flatten()
}

/// Native multi-file dialog for importing `.m3u` / `.m3u8` playlists. Empty vec = cancelled.
#[tauri::command]
pub async fn pick_playlist_files(app: AppHandle) -> Vec<String> {
    if crate::testmode::enabled() {
        return crate::testmode::dialog_answer("RIFF_TEST_PICK_PLAYLISTS")
            .map(|s| s.split(';').filter(|x| !x.is_empty()).map(str::to_string).collect())
            .unwrap_or_default();
    }
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title(riff_core::i18n::tr("import.dialogTitle", "Import playlists"))
        .add_filter(riff_core::i18n::tr("export.filterName", "M3U8 playlist"), &["m3u8", "m3u"])
        .pick_files(move |files| {
            let out = files
                .unwrap_or_default()
                .into_iter()
                .filter_map(|p| p.into_path().ok().map(|p| p.to_string_lossy().into_owned()))
                .collect();
            let _ = tx.send(out);
        });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().unwrap_or_default()).await.unwrap_or_default()
}

#[tauri::command]
pub fn load_ui_state() -> Option<serde_json::Value> {
    static FIRST: std::sync::Once = std::sync::Once::new();
    FIRST.call_once(|| log::info!("startup: UI script running (first load_ui_state)"));
    // tolerant (persist.rs): a truncated ui.json falls back to ui.json.bak, the bad file is kept
    crate::persist::read_json(&riff_core::paths::ui_state_file()).0.filter(|v| v.is_object())
}

/// The newest UI state not written yet. Saves are frequent (scroll / cursor positions), so the
/// command only parks the blob here and a blocking-pool task writes it: no file I/O on the UI
/// thread, bursts collapse into one write, and the last state always wins.
static UI_PENDING: parking_lot::Mutex<Option<serde_json::Value>> = parking_lot::Mutex::new(None);
static UI_WRITER: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Write the parked UI state, if any (also called on exit, lifecycle.rs).
pub fn flush_ui_state() -> Result<(), String> {
    let _w = UI_WRITER.lock(); // one writer: states reach the disk in the order they were parked
    let Some(state) = UI_PENDING.lock().take() else { return Ok(()) };
    let bytes = serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?;
    crate::persist::write_settings(&riff_core::paths::ui_state_file(), &bytes).map_err(|e| format!("ui.json: {e}"))
}

/// Sync on purpose: it runs on the main thread in IPC order and only parks the blob (no I/O), so
/// whatever the UI sent before an exit is there for the exit handler to flush.
#[tauri::command]
pub fn save_ui_state(state: serde_json::Value) -> Result<(), String> {
    if !state.is_object() {
        return Err("ui state must be an object".into());
    }
    *UI_PENDING.lock() = Some(state);
    tauri::async_runtime::spawn_blocking(|| {
        if let Err(e) = flush_ui_state() {
            log::warn!("{e}");
        }
    });
    Ok(())
}

/// Atomic, fsynced write (temp file + rename) — see persist.rs. Settings files that must survive
/// a bad write use `persist::write_settings`, which also keeps a `.bak`.
pub fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    crate::persist::write_atomic(path, bytes)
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
    let path = window_file();
    let (v, src) = crate::persist::read_json(&path);
    let (g, dropped) = riff_core::lenient::from_value::<WindowGeom>(&v?);
    crate::persist::report_dropped(&path, src, &dropped);
    Some(g)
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
            let _ = crate::persist::write_settings(&window_file(), &b);
        }
    }
}

/// At least 120×80 px must be reachable on one monitor, including when restoring the mini strip.
fn visible_on_monitor(g: &WindowGeom, monitors: &[(i32, i32, u32, u32)]) -> bool {
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let ix = (g.x + g.width as i32).min(mx + mw as i32) - g.x.max(mx);
        let iy = (g.y + g.height as i32).min(my + mh as i32) - g.y.max(my);
        ix >= 120 && iy >= 80
    })
}

/// A saved full window must also have plausible dimensions.
pub fn geom_on_screen(g: &WindowGeom, monitors: &[(i32, i32, u32, u32)]) -> bool {
    g.width >= 200 && g.height >= 150 && visible_on_monitor(g, monitors)
}

/// Riff 0.1.0 saved the geometry of the *maximized* window as the normal one (`x = y = -8`, the
/// size of the whole work area). Restoring that and maximizing looks right — until the user
/// un-maximizes and gets a "normal" window that still covers the screen. For a saved rectangle
/// that is flagged maximized and spans a whole monitor: a centred ¾-size rectangle on that
/// monitor to use as the normal geometry instead.
pub fn normal_geom_for_maximized(g: &WindowGeom, monitors: &[(i32, i32, u32, u32)]) -> Option<WindowGeom> {
    if !g.maximized {
        return None;
    }
    // (saved = outer position, which sits a border width outside the monitor, + client size: as
    // wide as the monitor, a caption and a taskbar less high)
    let &(mx, my, mw, mh) = monitors.iter().find(|&&(mx, my, mw, mh)| {
        (mx - 16..=mx).contains(&g.x) && (my - 16..=my).contains(&g.y) && g.width as u64 * 100 >= mw as u64 * 95 && g.height as u64 * 100 >= mh as u64 * 85
    })?;
    let (w, h) = (mw * 3 / 4, mh * 3 / 4);
    Some(WindowGeom { x: mx + ((mw - w) / 2) as i32, y: my + ((mh - h) / 2) as i32, width: w, height: h, ..*g })
}

/// Apply the saved geometry (call while the window is still hidden).
pub fn restore_window_geom(w: &WebviewWindow) {
    let Some(g) = read_window_file() else { return };
    let monitors = monitors_of(w);
    if !geom_on_screen(&g, &monitors) {
        log::info!("window.json geometry off-screen, ignored: {g:?}");
        return;
    }
    let g = normal_geom_for_maximized(&g, &monitors).unwrap_or(g);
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
        set_in_tray(app, false); // before `show`: the page starts painting while the window appears
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

// ---- web view visibility (AGENTS.md §3 «hidden window = no rendering») ----
//
// WebView2 is told when nobody can see the main window: hidden to the tray (also a `--minimized`
// autostart that stays there) or minimized. The page then gets `document.hidden`: no rAF, no
// painting, the viz stream off (vizStream.ts), timers throttled — nothing UI-side may need to run
// on time while hidden (the sleep timer lives in the backend, sleep.rs). The mini player is the
// same window, so the same rules apply. A hidden *test* window (testmode.rs) is not "in the tray":
// it keeps rendering for CDP; `test_window` drives the real path.

/// The main window is hidden to the tray (by us; minimized is read from the window itself).
static IN_TRAY: AtomicBool = AtomicBool::new(false);
/// What WebView2 was told last: 0 = nothing yet, 1 = visible, 2 = hidden, 3 = hidden + low memory.
static TOLD: AtomicU8 = AtomicU8::new(0);

/// The window went to / came back from the tray → WebView2 visibility + memory level.
pub fn set_in_tray(app: &AppHandle, on: bool) {
    IN_TRAY.store(on, Ordering::SeqCst);
    sync_webview_visibility(app);
}

/// Bring WebView2 in line with the window: call after hide / show / minimize / restore
/// (`WindowEvent::Resized` covers minimize and restore from the taskbar).
pub fn sync_webview_visibility(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    let want = webview_level(IN_TRAY.load(Ordering::SeqCst), w.is_minimized().unwrap_or(false));
    let before = TOLD.swap(want, Ordering::SeqCst);
    if before == want {
        return;
    }
    log::info!("webview: {}", ["", "visible", "hidden (minimized)", "hidden (tray, low memory)"][want as usize]);
    crate::os::webview::set_visible(&w, want == 1, want == 3);
}

/// 1 = visible, 2 = hidden (minimized: keep the caches, it comes back often), 3 = hidden + low memory (tray).
fn webview_level(in_tray: bool, minimized: bool) -> u8 {
    if in_tray {
        3
    } else if minimized {
        2
    } else {
        1
    }
}

/// What the web view was last told (`test_window`, E2E).
fn told_name() -> &'static str {
    ["unknown", "visible", "minimized", "tray"][TOLD.load(Ordering::SeqCst) as usize]
}

/// Test instances only: drive the hide-to-tray / show path without a tray icon (E2E, perf
/// measurements). `tray` = what `hide_to_tray` does to the web view, `show` = what `focus_main`
/// does (the test window itself stays as testmode.rs left it). Returns the web view state.
#[tauri::command]
pub fn test_window(app: AppHandle, action: String) -> Result<String, String> {
    if !crate::testmode::enabled() {
        return Err("test mode only".into());
    }
    match action.as_str() {
        "tray" => set_in_tray(&app, true),
        "show" => set_in_tray(&app, false),
        "state" => {}
        _ => return Err(format!("unknown action {action}")),
    }
    Ok(told_name().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webview_visibility_follows_tray_and_minimize() {
        assert_eq!(webview_level(false, false), 1, "on screen");
        assert_eq!(webview_level(false, true), 2, "minimized: hidden, caches kept");
        assert_eq!(webview_level(true, false), 3, "tray: hidden + low memory");
        assert_eq!(webview_level(true, true), 3, "minimize-to-tray");
    }

    #[test]
    fn geometry_must_be_on_a_monitor() {
        let mons = [(0, 0, 2560, 1440), (2560, 0, 1920, 1080)];
        let g = |x, y, w, h| WindowGeom { x, y, width: w, height: h, ..Default::default() };
        assert!(geom_on_screen(&g(100, 100, 1440, 900), &mons));
        assert!(geom_on_screen(&g(3000, 100, 1200, 800), &mons), "second monitor");
        assert!(!geom_on_screen(&g(5000, 100, 1200, 800), &mons), "unplugged monitor");
        assert!(!geom_on_screen(&g(-1400, -850, 1440, 900), &mons), "only a sliver visible");
        assert!(!geom_on_screen(&g(10, 10, 50, 50), &mons), "degenerate size");
        assert!(visible_on_monitor(&g(100, 100, 420, 88), &mons), "restore the mini strip's last position");
        assert!(!geom_on_screen(&g(100, 100, 420, 88), &mons), "too short for the full window");
        assert!(!geom_on_screen(&g(10, 10, 1440, 900), &[]));
    }

    /// window.json exactly as the user's 0.1.0 left it: the maximized window's own rectangle.
    #[test]
    fn maximized_geometry_from_0_1_0_gets_a_real_normal_size() {
        let mons = [(0, 0, 2560, 1440), (2560, 0, 1920, 1080)];
        let old: WindowGeom = serde_json::from_str(r#"{"x":-8,"y":-8,"width":2560,"height":1369,"maximized":true,"miniX":-1394,"miniY":562}"#).unwrap();
        assert!(geom_on_screen(&old, &mons));
        let n = normal_geom_for_maximized(&old, &mons).unwrap();
        assert_eq!((n.x, n.y, n.width, n.height), (320, 180, 1920, 1080), "centred, three quarters of the monitor");
        assert!(n.maximized, "still starts maximized");
        assert_eq!((n.mini_x, n.mini_y), (Some(-1394), Some(562)), "the rest is untouched");
        assert!(geom_on_screen(&n, &mons));
        // maximized on the second monitor → normal size on that monitor
        let second = WindowGeom { x: 2552, y: -8, width: 1920, height: 1009, maximized: true, ..Default::default() };
        let n = normal_geom_for_maximized(&second, &mons).unwrap();
        assert_eq!((n.x, n.y, n.width, n.height), (2800, 135, 1440, 810));
        // a proper normal rectangle (what 0.2.0 saves) and a non-maximized window are left alone
        let ok = WindowGeom { x: 100, y: 80, width: 1440, height: 900, maximized: true, ..Default::default() };
        assert_eq!(normal_geom_for_maximized(&ok, &mons), None);
        assert_eq!(normal_geom_for_maximized(&WindowGeom { maximized: false, ..old }, &mons), None);
        assert_eq!(normal_geom_for_maximized(&old, &[]), None);
    }

    #[test]
    fn explorer_only_gets_existing_absolute_paths() {
        let d = std::env::temp_dir().join(format!("riff-reveal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Album")).unwrap();
        let f = d.join("Album").join("a, b.flac");
        std::fs::write(&f, b"x").unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        assert_eq!(reveal_target(&s(&f)), Ok(Reveal::Select(f.clone())));
        // a track whose file is gone → the nearest folder that still exists, never the missing path
        assert_eq!(reveal_target(&s(&d.join("Album").join("gone.flac"))), Ok(Reveal::Open(d.join("Album"))));
        assert_eq!(reveal_target(&s(&d.join("Nope").join("deeper").join("gone.flac"))), Ok(Reveal::Open(d.clone())));
        // `..` is folded before anything is handed to Explorer
        assert_eq!(reveal_target(&s(&d.join("Album").join("..").join("Album").join("a, b.flac"))), Ok(Reveal::Select(f)));
        for bad in ["", "relative\\a.flac", "a.flac", "C:\\x\" /e,/root,C:\\", "C:\\a\nb"] {
            assert!(reveal_target(bad).is_err(), "{bad:?}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
