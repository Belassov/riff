//! Windows integration («Система» settings tab): global hotkeys, taskbar thumbnail buttons +
//! progress, close/minimize to tray, Explorer drag overlay events, track-change toasts, Discord
//! Rich Presence, autostart. Settings are backend-owned (`data/system.json`) because they act
//! before the UI loads; `set_system_settings` applies changes live.
//!
//! Rules:
//!   - every feature has one switch, surprising ones are off by default (`SystemSettings`);
//!   - an E2E test instance (`RIFF_TEST_MODE=1`) applies none of them unless
//!     `RIFF_TEST_ALLOW=taskbar,tray,hotkeys,notifications,discord,autostart` names the feature;
//!   - nothing here runs on the audio thread; the engine's event thread only posts work
//!     (main-thread closures, a channel send, a short-lived thread for metadata/covers);
//!   - raw Win32/WinRT lives in `os/` (taskbar, toast, autostart, registry).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use riff_core::i18n::tr;
use riff_core::{DiscordStatus, FileDrag, PlaybackStatus, PlayerState, SystemSettings, SystemStatus, TrackId, GLOBAL_ACTIONS};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::discord::{Discord, Msg as DiscordMsg, Presence};
use crate::os::taskbar::{self, Progress, ThumbButton};
use crate::os::{autostart, toast};
use crate::state::AppState;

const TRAY_ID: &str = "riff";
const VOLUME_STEP: f32 = 0.05;

// ---------------------------------------------------------------------------------------------
// test-mode gating
// ---------------------------------------------------------------------------------------------

/// Does a comma-separated allow list name `feature`?
pub fn allow_list_has(list: &str, feature: &str) -> bool {
    list.split(',').any(|f| f.trim().eq_ignore_ascii_case(feature))
}

/// May this process apply `feature` (`taskbar`, `tray`, `hotkeys`, `notifications`, `discord`,
/// `autostart`)? Always outside test mode; in a test instance only when `RIFF_TEST_ALLOW` says so.
pub fn allowed(feature: &str) -> bool {
    if !crate::testmode::enabled() {
        return true;
    }
    std::env::var("RIFF_TEST_ALLOW").is_ok_and(|v| allow_list_has(&v, feature))
}

// ---------------------------------------------------------------------------------------------
// settings file
// ---------------------------------------------------------------------------------------------

pub fn settings_path() -> PathBuf {
    riff_core::paths::data_dir().join("system.json")
}

/// Keep only known actions, fill missing ones with their defaults, trim everything.
pub fn sanitize(mut s: SystemSettings) -> SystemSettings {
    let defaults = SystemSettings::default_global_keys();
    s.global_keys.retain(|k, _| GLOBAL_ACTIONS.contains(&k.as_str()));
    for (k, v) in defaults {
        s.global_keys.entry(k).or_insert(v);
    }
    for v in s.global_keys.values_mut() {
        *v = v.trim().chars().take(48).collect();
    }
    s.discord_app_id = s.discord_app_id.trim().chars().take(32).collect();
    s
}

/// Tolerant (persist.rs): a truncated file falls back to `system.json.bak` (the bad file is kept as
/// `system.json.corrupt-<ts>`), a field that does not fit costs only that field.
pub fn load_settings(path: &Path) -> SystemSettings {
    sanitize(crate::persist::load(path))
}

pub fn save_settings(path: &Path, s: &SystemSettings) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?;
    crate::persist::write_settings(path, &bytes).map_err(|e| format!("system.json: {e}"))
}

// ---------------------------------------------------------------------------------------------
// global hotkeys
// ---------------------------------------------------------------------------------------------

/// UI combo (`Ctrl+Alt+ArrowRight`, the format of `comboFromEvent` in src/commands/registry.ts)
/// → OS shortcut. Errors are user-facing (UI language) and shown inline in the settings tab.
pub fn parse_combo(combo: &str) -> Result<Shortcut, String> {
    let unparsable = || tr("hotkeys.unparsable", "Couldn't read the shortcut");
    let combo = combo.trim();
    // the key itself may be "+": "Ctrl++"
    let (mods_part, key) = match combo.strip_suffix("++") {
        Some(m) => (m, "+"),
        None if combo == "+" => ("", "+"),
        None => match combo.rsplit_once('+') {
            Some((m, k)) => (m, k),
            None => ("", combo),
        },
    };
    let mut mods = Modifiers::empty();
    for m in mods_part.split('+').filter(|m| !m.is_empty()) {
        mods |= match m {
            "Ctrl" => Modifiers::CONTROL,
            "Alt" => Modifiers::ALT,
            "Shift" => Modifiers::SHIFT,
            "Win" | "Meta" => Modifiers::SUPER,
            _ => return Err(unparsable()),
        };
    }
    let code_name: String = match key {
        "" => return Err(unparsable()),
        k if k.len() == 1 && k.as_bytes()[0].is_ascii_alphabetic() => format!("Key{}", k.to_ascii_uppercase()),
        k if k.len() == 1 && k.as_bytes()[0].is_ascii_digit() => format!("Digit{k}"),
        "," | "<" => "Comma".into(),
        "." | ">" => "Period".into(),
        "/" | "?" => "Slash".into(),
        ";" | ":" => "Semicolon".into(),
        "'" | "\"" => "Quote".into(),
        "[" | "{" => "BracketLeft".into(),
        "]" | "}" => "BracketRight".into(),
        "\\" | "|" => "Backslash".into(),
        "-" | "_" => "Minus".into(),
        "=" | "+" => "Equal".into(),
        "`" | "~" => "Backquote".into(),
        k => k.to_string(),
    };
    let code = Code::from_str(&code_name).map_err(|_| tr("hotkeys.badKey", "This key can't be used for a global shortcut"))?;
    let standalone_ok = code_name.starts_with("Media") || code_name.starts_with("Audio") || (code_name.starts_with('F') && code_name[1..].parse::<u8>().is_ok());
    if !mods.intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER) && !standalone_ok {
        return Err(tr("hotkeys.needModifier", "Add Ctrl or Alt — otherwise the key stops working in other programs"));
    }
    // combos every other program relies on: registering them globally would break those programs
    let reserved = (mods == Modifiers::ALT && code == Code::F4)
        || (mods == Modifiers::CONTROL && matches!(code, Code::KeyC | Code::KeyV | Code::KeyX | Code::KeyZ | Code::KeyY | Code::KeyA | Code::KeyS));
    if reserved {
        return Err(tr("hotkeys.reserved", "Other programs need this shortcut — choose another one"));
    }
    Ok(Shortcut::new(Some(mods), code))
}

/// The OS refused to register a shortcut.
fn hotkey_taken() -> String {
    tr("hotkeys.taken", "The shortcut is taken by another program or the system")
}

/// Which actions get which shortcut, and which ones cannot (bad combo, duplicate).
pub fn plan_hotkeys(s: &SystemSettings) -> (Vec<(&'static str, Shortcut)>, BTreeMap<String, String>) {
    let mut plan: Vec<(&'static str, Shortcut)> = Vec::new();
    let mut errors = BTreeMap::new();
    if !s.global_hotkeys {
        return (plan, errors);
    }
    for action in GLOBAL_ACTIONS {
        let combo = s.global_keys.get(action).map(String::as_str).unwrap_or("");
        if combo.is_empty() {
            continue;
        }
        match parse_combo(combo) {
            Err(e) => {
                errors.insert(action.to_string(), e);
            }
            Ok(sc) if plan.iter().any(|(_, p)| p.id() == sc.id()) => {
                errors.insert(action.to_string(), tr("hotkeys.duplicate", "The same shortcut is assigned to another action"));
            }
            Ok(sc) => plan.push((action, sc)),
        }
    }
    (plan, errors)
}

fn run_action(app: &AppHandle, action: &str) {
    let Some(st) = app.try_state::<Arc<AppState>>().map(|s| s.inner().clone()) else { return };
    match action {
        "playPause" => st.player.toggle_play(),
        "next" => st.player.next(),
        "prev" => st.player.prev(),
        "volUp" | "volDown" => {
            let cur = st.player.state();
            let d = if action == "volUp" { VOLUME_STEP } else { -VOLUME_STEP };
            if cur.muted && d > 0.0 {
                st.player.set_muted(false);
            }
            st.player.set_volume((cur.volume + d).clamp(0.0, 1.0));
        }
        "toggleWindow" => toggle_main_window(app),
        "love" => {
            // DB write → own thread (may wait for a scan transaction)
            std::thread::spawn(move || {
                let Some(id) = st.player.state().track_id.filter(|id| *id >= 0) else { return };
                let Ok(Some(t)) = st.lib.track(id) else { return };
                match st.lib.set_loved(id, !t.loved) {
                    Ok(()) => st.emit_patch(&[id]),
                    Err(e) => log::warn!("global hotkey love: {e:#}"),
                }
            });
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------------------------
// the manager
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
struct NowMeta {
    id: TrackId,
    title: String,
    artist: String,
    album: String,
}

pub struct System {
    app: AppHandle,
    settings: RwLock<SystemSettings>,
    status: Mutex<SystemStatus>,
    discord: Option<Discord>,
    /// The global-shortcut plugin is installed (never in a test instance without the allowance).
    hotkeys_ready: AtomicBool,
    taskbar_ready: AtomicBool,
    /// Last (state, progress bucket) pushed to the taskbar; `u32::MAX` = force the next push.
    taskbar_key: AtomicU32,
    /// When the main window last lost focus (a tray click steals it just before the click arrives).
    last_blur: Mutex<Option<Instant>>,
    /// Started with `--minimized` and not shown yet.
    start_hidden: AtomicBool,
    /// Metadata of the current track (for the tray tooltip / Discord on pause, seek …).
    now: Mutex<Option<NowMeta>>,
    /// A toast of ours may be on screen / in the notification centre.
    toast_shown: AtomicBool,
    toast_cover: Mutex<Option<PathBuf>>,
    /// Single worker for track metadata/tray/Discord/debounced toast (replaces per-skip thread spawns).
    track_tx: Mutex<std::sync::mpsc::Sender<(Arc<AppState>, TrackId, bool)>>,
}

static SYSTEM: OnceLock<Arc<System>> = OnceLock::new();

pub fn get() -> Option<&'static Arc<System>> {
    SYSTEM.get()
}

impl System {
    pub fn settings(&self) -> SystemSettings {
        self.settings.read().clone()
    }

    pub fn status(&self) -> SystemStatus {
        self.status.lock().clone()
    }

    fn update_status(&self, f: impl FnOnce(&mut SystemStatus)) {
        let changed = {
            let mut st = self.status.lock();
            let before = st.clone();
            f(&mut st);
            (*st != before).then(|| st.clone())
        };
        if let Some(st) = changed {
            let _ = self.app.emit("system:status", &st);
        }
    }

    fn main_window(&self) -> Option<tauri::WebviewWindow> {
        self.app.get_webview_window("main")
    }

    // ---- hotkeys ----

    fn apply_hotkeys(&self, s: &SystemSettings) {
        if !self.hotkeys_ready.load(Ordering::Relaxed) {
            return;
        }
        let gs = self.app.global_shortcut();
        if let Err(e) = gs.unregister_all() {
            log::warn!("global hotkeys: unregister: {e}");
        }
        let (plan, mut errors) = plan_hotkeys(s);
        for (action, sc) in plan {
            let r = gs.on_shortcut(sc, move |app, _sc, ev| {
                if ev.state == ShortcutState::Pressed {
                    run_action(app, action);
                }
            });
            if let Err(e) = r {
                log::warn!("global hotkey {action} ({}): {e}", s.global_keys.get(action).map(String::as_str).unwrap_or(""));
                errors.insert(action.to_string(), hotkey_taken());
            }
        }
        if s.global_hotkeys {
            log::info!("global hotkeys: on, {} not registered", errors.len());
        }
        self.update_status(|st| st.hotkey_errors = errors);
    }

    /// The hotkey errors on show, re-worded in the current UI language (no re-registration: the
    /// texts of the settings' own problems are recomputed, the rest were refused by the OS).
    fn relabel_hotkey_errors(&self) {
        let (_, plan_errors) = plan_hotkeys(&self.settings());
        self.update_status(|st| {
            for (action, msg) in st.hotkey_errors.iter_mut() {
                *msg = plan_errors.get(action).cloned().unwrap_or_else(hotkey_taken);
            }
        });
    }

    // ---- taskbar ----

    fn push_taskbar(&self, status: PlaybackStatus, position: f64, duration: f64) {
        if !self.taskbar_ready.load(Ordering::Relaxed) {
            return;
        }
        let playing = status == PlaybackStatus::Playing;
        let frac = if duration > 0.0 { (position / duration).clamp(0.0, 1.0) as f32 } else { 0.0 };
        let progress = match status {
            _ if !self.settings.read().taskbar_progress => Progress::None,
            PlaybackStatus::Stopped => Progress::None,
            PlaybackStatus::Playing => Progress::Playing(frac),
            PlaybackStatus::Paused => Progress::Paused(frac),
        };
        // 200 steps are plenty for a taskbar button; identical pushes are skipped
        let kind = match progress {
            Progress::None => 0u32,
            Progress::Playing(_) => 1,
            Progress::Paused(_) => 2,
        };
        let key = (playing as u32) << 20 | kind << 16 | (frac * 200.0).round() as u32;
        if self.taskbar_key.swap(key, Ordering::Relaxed) == key {
            return;
        }
        let _ = self.app.run_on_main_thread(move || {
            taskbar::set_playing(playing);
            taskbar::set_progress(progress);
        });
    }

    // ---- tray ----

    fn set_tray_tooltip(&self, meta: Option<&NowMeta>) {
        if !allowed("tray") {
            return;
        }
        let Some(tray) = self.app.tray_by_id(TRAY_ID) else { return };
        let text = meta.map(now_line).filter(|t| !t.is_empty()).unwrap_or_else(|| "Riff".into());
        // the shell truncates tooltips at 127 UTF-16 units
        let text: String = text.chars().take(120).collect();
        // Posted, not awaited: `TrayIcon::set_tooltip` blocks its caller until the main thread
        // has run it, and one caller is the engine's event thread (track → none). That thread
        // must never wait for the UI thread — a busy main thread would stall the player's
        // command loop, and at exit (main thread inside `lifecycle::shutdown`, waiting for the
        // engine) the two would wait for each other until the shutdown time-out.
        let _ = self.app.run_on_main_thread(move || {
            let _ = tray.set_tooltip(Some(text));
        });
    }

    fn was_foreground(&self, w: &tauri::WebviewWindow) -> bool {
        w.is_focused().unwrap_or(false) || self.last_blur.lock().is_some_and(|t| t.elapsed() < Duration::from_millis(500))
    }

    /// Hide the main window; the tray icon brings it back. No-op without a tray.
    fn hide_to_tray(&self) {
        if !allowed("tray") || self.app.tray_by_id(TRAY_ID).is_none() {
            return;
        }
        let Some(w) = self.main_window() else { return };
        crate::window::save_window_geom(&self.app);
        let _ = w.hide();
        crate::window::set_in_tray(&self.app, true); // nothing renders while in the tray
        let first = {
            let mut s = self.settings.write();
            !std::mem::replace(&mut s.tray_hint_shown, true)
        };
        if first {
            let s = self.settings();
            if let Err(e) = save_settings(&settings_path(), &s) {
                log::warn!("{e}");
            }
            if allowed("notifications") {
                // WinRT + registry: not on the UI thread
                std::thread::spawn(|| {
                    if let Some(sys) = get() {
                        let title = tr("toast.trayHintTitle", "Riff is minimized to the tray");
                        let body = tr("toast.trayHintBody", "Click the icon to bring the window back. Quit is in the icon's menu or Ctrl+Q.");
                        sys.show_toast(&[&title, &body], None, "tray");
                    }
                });
            }
        }
    }

    // ---- notifications ----

    fn toast_dir() -> PathBuf {
        riff_core::paths::data_dir().join("toast")
    }

    fn show_toast(&self, lines: &[&str], image: Option<&Path>, tag: &str) {
        let dir = Self::toast_dir();
        let icon = dir.join("riff.png");
        if !icon.exists() {
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(&icon, include_bytes!("../icons/128x128.png"));
        }
        let r = toast::register_app(toast::APP_ID, "Riff", icon.exists().then_some(icon.as_path())).and_then(|()| {
            let app = self.app.clone();
            toast::show(toast::APP_ID, &toast::toast_xml(lines, image), tag, 120, Some(Box::new(move || crate::window::focus_main(&app))))
        });
        match r {
            Ok(()) => {
                self.toast_shown.store(true, Ordering::Relaxed);
                self.update_status(|st| st.notification_error = None);
            }
            Err(e) => {
                log::warn!("toast: {e}");
                self.update_status(|st| st.notification_error = Some(e));
            }
        }
    }

    /// Cover thumbnail as a file the toast can reference (one file, replaced per album).
    fn write_toast_cover(&self, key: &str, bytes: &[u8], mime: &str) -> Option<PathBuf> {
        let ext = match mime {
            "image/jpeg" => "jpg",
            "image/png" => "png",
            _ => return None, // toasts do not render webp & co.
        };
        let name: String = key.chars().filter(|c| c.is_ascii_alphanumeric()).take(40).collect();
        let dir = Self::toast_dir();
        let path = dir.join(format!("cover-{name}.{ext}"));
        let mut last = self.toast_cover.lock();
        if last.as_deref() != Some(path.as_path()) {
            std::fs::create_dir_all(&dir).ok()?;
            if last.is_none() {
                // first toast of this run: the cover file of the previous run is still there
                // (one more per session would pile up for ever)
                remove_toast_covers(&dir);
            }
            std::fs::write(&path, bytes).ok()?;
            if let Some(old) = last.replace(path.clone()) {
                let _ = std::fs::remove_file(old);
            }
        }
        Some(path)
    }

    /// «Уведомление о смене трека» was switched on (or is on at startup): tell the settings tab
    /// right away when Windows would not show it (notifications disabled, policy …).
    fn check_notifications(&self) {
        let r = toast::register_app(toast::APP_ID, "Riff", None).and_then(|()| toast::check(toast::APP_ID));
        if let Err(e) = &r {
            log::warn!("track notifications will not show: {e}");
        }
        self.update_status(|st| st.notification_error = r.err());
    }

    /// Is the app id still needed in the registry? (track toasts, or the pending tray hint)
    fn toast_registration_needed(s: &SystemSettings) -> bool {
        s.track_notifications || ((s.close_to_tray || s.minimize_to_tray) && !s.tray_hint_shown)
    }

    // ---- discord ----

    fn push_discord(&self, s: &PlayerState) {
        let Some(d) = self.discord.as_ref() else { return };
        if !self.settings.read().discord {
            return;
        }
        let meta = self.now.lock().clone();
        match (s.status, meta) {
            // a slow source still being opened: nothing is audible, the elapsed clock must not
            // start yet — the state that ends the loading sends the presence
            (PlaybackStatus::Playing, _) if s.loading => {}
            (PlaybackStatus::Playing, Some(m)) if Some(m.id) == s.track_id => {
                let now = riff_core::now_ms();
                let start_ms = now - (s.position.max(0.0) * 1000.0) as i64;
                let end_ms = (s.duration > 0.0).then(|| start_ms + (s.duration * 1000.0) as i64);
                d.send(DiscordMsg::Playing(Presence { details: now_line(&m), state: m.album, start_ms, end_ms }));
            }
            (PlaybackStatus::Playing, _) => {} // metadata still loading; the track thread sends it
            _ => d.send(DiscordMsg::Paused),
        }
    }

    // ---- applying settings ----

    /// Persist + apply `next`. `force` re-applies everything (startup).
    fn apply(&self, next: SystemSettings, force: bool) -> SystemStatus {
        let mut next = sanitize(next);
        let prev = self.settings();
        next.tray_hint_shown |= prev.tray_hint_shown;
        if next != prev {
            *self.settings.write() = next.clone();
            if let Err(e) = save_settings(&settings_path(), &next) {
                log::warn!("{e}");
            }
        }
        if force || next.global_hotkeys != prev.global_hotkeys || next.global_keys != prev.global_keys {
            self.apply_hotkeys(&next);
        }
        // autostart: on startup the path is refreshed only while enabled (portable folder may have moved)
        if allowed("autostart") && (next.autostart != prev.autostart || (force && next.autostart)) {
            let r = autostart::sync(next.autostart);
            if let Err(e) = &r {
                log::warn!("autostart: {e}");
            }
            self.update_status(|st| st.autostart_error = r.err());
        }
        if let Some(d) = self.discord.as_ref() {
            d.send(DiscordMsg::Config { enabled: next.discord, app_id: next.discord_app_id.clone() });
        }
        if allowed("notifications") && (force || Self::toast_registration_needed(&next) != Self::toast_registration_needed(&prev)) && !Self::toast_registration_needed(&next) {
            if self.toast_shown.swap(false, Ordering::Relaxed) {
                toast::clear(toast::APP_ID);
            }
            toast::unregister_app(toast::APP_ID);
            self.update_status(|st| st.notification_error = None);
        }
        if allowed("notifications") && next.track_notifications && (force || !prev.track_notifications) {
            // WinRT + registry → not on the caller's (maybe UI) thread
            std::thread::spawn(|| {
                if let Some(sys) = get() {
                    sys.check_notifications();
                }
            });
        }
        // progress switch / Discord switch take effect now, not on the next state change
        self.taskbar_key.store(u32::MAX, Ordering::Relaxed);
        if let Some(st) = self.app.try_state::<Arc<AppState>>() {
            let cur = st.player.state();
            self.push_taskbar(cur.status, cur.position, cur.duration);
            if next.discord && (force || !prev.discord || next.discord_app_id != prev.discord_app_id) {
                self.push_discord(&cur);
            }
        }
        self.status()
    }
}

/// Delete every `cover-*.jpg|png` this module wrote into `data/toast/` (regular files directly
/// in that folder only; the app icon `riff.png` and anything else stays). Returns how many went.
fn remove_toast_covers(dir: &Path) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            name.starts_with("cover-") && (name.ends_with(".jpg") || name.ends_with(".png")) && e.file_type().is_ok_and(|t| t.is_file())
        })
        .filter(|e| std::fs::remove_file(e.path()).is_ok())
        .count()
}

/// «Artist — Title» (or just the title).
fn now_line(m: &NowMeta) -> String {
    match (m.artist.trim(), m.title.trim()) {
        ("", t) => t.to_string(),
        (a, "") => a.to_string(),
        (a, t) => format!("{a} — {t}"),
    }
}

// ---------------------------------------------------------------------------------------------
// wiring (called from lib.rs / state.rs / media.rs)
// ---------------------------------------------------------------------------------------------

/// Call once from `setup`, after the tray exists. Runs on the main thread.
pub fn init(app: &AppHandle, state: &Arc<AppState>) {
    let settings = load_settings(&settings_path());
    let discord = allowed("discord")
        .then(|| {
            Discord::spawn(Arc::new(|status: DiscordStatus, user: Option<String>, err: Option<String>| {
                if let Some(sys) = get() {
                    sys.update_status(|st| {
                        st.discord = status;
                        st.discord_user = user;
                        st.discord_error = err;
                    });
                }
            }))
        })
        .flatten();
    let start_hidden = autostart::started_minimized() && allowed("tray") && app.tray_by_id(TRAY_ID).is_some();
    let (track_tx, track_rx) = std::sync::mpsc::channel::<(Arc<AppState>, TrackId, bool)>();
    let sys = Arc::new(System {
        app: app.clone(),
        settings: RwLock::new(settings.clone()),
        status: Mutex::new(SystemStatus { active: !crate::testmode::enabled(), ..Default::default() }),
        discord,
        hotkeys_ready: AtomicBool::new(false),
        taskbar_ready: AtomicBool::new(false),
        taskbar_key: AtomicU32::new(u32::MAX),
        last_blur: Mutex::new(None),
        start_hidden: AtomicBool::new(start_hidden),
        now: Mutex::new(None),
        toast_shown: AtomicBool::new(false),
        toast_cover: Mutex::new(None),
        track_tx: Mutex::new(track_tx),
    });
    if SYSTEM.set(sys.clone()).is_err() {
        return; // already initialised
    }
    let _ = std::thread::Builder::new().name("riff-system-track".into()).spawn(move || {
        let mut pending: Option<(Arc<AppState>, TrackId, bool)> = None;
        loop {
            let mut job = match pending.take() {
                Some(j) => j,
                None => match track_rx.recv() {
                    Ok(j) => j,
                    Err(_) => break,
                },
            };
            while let Ok(newer) = track_rx.try_recv() {
                job = newer;
            }
            let next = crate::recover::contain("system track worker", || run_track_job(&job.0, job.1, job.2, &track_rx));
            if let Some(Some(newer)) = next {
                pending = Some(newer);
            }
        }
    });
    if start_hidden {
        log::info!("startup: --minimized → staying in the tray");
    }

    if allowed("hotkeys") {
        match app.plugin(tauri_plugin_global_shortcut::Builder::new().build()) {
            Ok(()) => sys.hotkeys_ready.store(true, Ordering::Relaxed),
            Err(e) => log::warn!("global hotkeys unavailable: {e}"),
        }
    }

    if allowed("taskbar") {
        if let Some(hwnd) = sys.main_window().as_ref().and_then(crate::window::hwnd) {
            // through the state every time (not a `Player` clone): the engine can be replaced (recover.rs)
            let weak = Arc::downgrade(state);
            let r = taskbar::install(hwnd, move |b| {
                let Some(st) = weak.upgrade() else { return };
                match b {
                    ThumbButton::Previous => st.player.prev(),
                    ThumbButton::PlayPause => st.player.toggle_play(),
                    ThumbButton::Next => st.player.next(),
                }
            });
            match r {
                Ok(()) => sys.taskbar_ready.store(true, Ordering::Relaxed),
                Err(e) => log::warn!("taskbar: {e}"),
            }
        }
    }

    sys.apply(settings, true);

    // Current (restored) track → tray tooltip, taskbar, Discord.
    let cur = state.player.state();
    on_player_state(state, &cur, true);

    // Taskbar progress follows the position once a second while playing (the engine does not
    // stream positions); `push_taskbar` drops pushes that would not change anything.
    let weak = Arc::downgrade(state);
    let tick = std::thread::Builder::new().name("riff-system-tick".into()).spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let Some(st) = weak.upgrade() else { break };
        let Some(sys) = get() else { break };
        if !sys.taskbar_ready.load(Ordering::Relaxed) {
            break;
        }
        // a panic in one tick must not freeze the taskbar progress for the rest of the session
        crate::recover::contain("system tick", || {
            let (status, duration) = {
                let last = st.last.lock();
                (last.status, last.duration)
            };
            if status == PlaybackStatus::Playing {
                sys.push_taskbar(status, st.player.position(), duration);
            }
        });
    });
    if let Err(e) = tick {
        log::warn!("system tick thread: {e}");
    }
}

/// Engine state change (engine event thread → must stay cheap).
pub fn on_player_state(state: &Arc<AppState>, s: &PlayerState, track_changed: bool) {
    let Some(sys) = get() else { return };
    sys.push_taskbar(s.status, s.position, s.duration);

    if !track_changed {
        sys.push_discord(s);
        return;
    }
    let Some(id) = s.track_id else {
        *sys.now.lock() = None;
        sys.set_tray_tooltip(None);
        sys.push_discord(s);
        return;
    };
    // Metadata + cover (DB, maybe a slow disk) → single debounced worker thread.
    let was_playing = s.status == PlaybackStatus::Playing;
    let _ = sys.track_tx.lock().send((state.clone(), id, was_playing));
}

fn run_track_job(
    st: &Arc<AppState>,
    id: TrackId,
    was_playing: bool,
    rx: &std::sync::mpsc::Receiver<(Arc<AppState>, TrackId, bool)>,
) -> Option<(Arc<AppState>, TrackId, bool)> {
    let sys = get()?;
    let sp = riff_spotify::get().filter(|_| id < 0);
    let t = match sp {
        Some(sp) => sp.track(id),
        None if id >= 0 => st.lib.track(id).ok().flatten(),
        None => None,
    }?;
    let meta = NowMeta { id, title: t.title.clone(), artist: t.artist.clone(), album: t.album.clone() };
    *sys.now.lock() = Some(meta.clone());
    sys.set_tray_tooltip(Some(&meta));
    sys.push_discord(&st.player.state());

    // Toast: only for a track that started playing while Riff is in the background.
    if !was_playing || !allowed("notifications") || !sys.settings.read().track_notifications {
        return None;
    }
    // skipping through tracks quickly → wait up to 350 ms; a newer track cancels this toast immediately
    if let Ok(newer) = rx.recv_timeout(Duration::from_millis(350)) {
        return Some(newer);
    }
    if st.last.lock().track_id != Some(id) {
        return None;
    }
    let focused = sys.main_window().is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if focused {
        return None;
    }
    let cover = t.cover_key.as_deref().and_then(|k| {
        let (mime, bytes) = match sp {
            Some(sp) => sp.cover_bytes(k, 256),
            None => st.lib.cover_bytes(k, 256),
        }?;
        sys.write_toast_cover(k, &bytes, &mime)
    });
    sys.show_toast(&[&t.title, &t.artist, &t.album], cover.as_deref(), "track");
    None
}

/// Second `on_window_event` listener (lib.rs keeps its own for drops / geometry / session).
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    use tauri::{DragDropEvent, WindowEvent};
    if window.label() != "main" {
        return;
    }
    match event {
        // Explorer drag → the UI shows «Отпустите, чтобы добавить…» (features/overlays/DropOverlay.tsx)
        WindowEvent::DragDrop(DragDropEvent::Enter { paths, .. }) => {
            let _ = window.emit("files:drag", FileDrag { active: true, count: paths.len() as u32 });
        }
        WindowEvent::DragDrop(DragDropEvent::Leave) | WindowEvent::DragDrop(DragDropEvent::Drop { .. }) => {
            let _ = window.emit("files:drag", FileDrag::default());
        }
        _ => {}
    }
    let Some(sys) = get() else { return };
    match event {
        WindowEvent::Focused(false) => *sys.last_blur.lock() = Some(Instant::now()),
        WindowEvent::Focused(true) => {
            // back in Riff → the «now playing» toast is no longer news
            if sys.toast_shown.swap(false, Ordering::Relaxed) {
                std::thread::spawn(|| toast::clear(toast::APP_ID));
            }
        }
        WindowEvent::CloseRequested { api, .. } if sys.settings.read().close_to_tray && allowed("tray") && sys.app.tray_by_id(TRAY_ID).is_some() => {
            api.prevent_close();
            sys.hide_to_tray();
        }
        WindowEvent::Resized(_) if sys.settings.read().minimize_to_tray && window.is_minimized().unwrap_or(false) => sys.hide_to_tray(),
        _ => {}
    }
}

/// Minimize / restore (taskbar, Win+D, the caption button) → WebView2 visibility (window.rs).
/// Its own listener: it must not depend on the Windows integration having started.
pub fn on_window_visibility(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() == "main" && matches!(event, tauri::WindowEvent::Resized(_)) {
        crate::window::sync_webview_visibility(window.app_handle());
    }
}

/// Tray left click / global «показать-скрыть»: in front → hide to the tray, otherwise bring to front.
pub fn toggle_main_window(app: &AppHandle) {
    let (Some(sys), Some(w)) = (get(), app.get_webview_window("main")) else {
        crate::window::focus_main(app);
        return;
    };
    let shown = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
    if shown && sys.was_foreground(&w) {
        sys.hide_to_tray();
    } else {
        crate::window::focus_main(app);
    }
}

// ---------------------------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub fn get_system_settings() -> SystemSettings {
    get().map(|s| s.settings()).unwrap_or_default()
}

#[tauri::command]
pub async fn set_system_settings(settings: SystemSettings) -> Result<SystemStatus, String> {
    // registry / file / hotkey registration → not on the UI thread
    tauri::async_runtime::spawn_blocking(move || get().map(|s| s.apply(settings, false)).ok_or_else(|| "system integration is not initialised".to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_system_status() -> SystemStatus {
    get().map(|s| s.status()).unwrap_or_default()
}

/// Is there a tray icon (the way back to a hidden window)?
pub fn has_tray(app: &AppHandle) -> bool {
    allowed("tray") && app.tray_by_id(TRAY_ID).is_some()
}

/// First paint done: show the window — unless this start is `--minimized` (autostart).
#[tauri::command]
pub fn ui_ready(window: tauri::WebviewWindow) {
    crate::lifecycle::mark_ui_ready(); // (otherwise lifecycle.rs shows the window itself after 15 s)
    if crate::testmode::enabled() {
        return; // test instances are shown (or not) by testmode.rs
    }
    if get().is_some_and(|s| s.start_hidden.swap(false, Ordering::Relaxed)) {
        // `--minimized` (autostart): stays in the tray — and stops rendering now that the first
        // frame is done (earlier the page must paint to get here at all)
        crate::window::set_in_tray(window.app_handle(), true);
        return;
    }
    let _ = window.show();
}

/// The UI language changed (i18n.rs `set_ui_language`): refresh the texts the shell shows right now — the
/// taskbar thumbnail buttons' tooltips. The tray tooltip holds only «artist — title» / «Riff» (nothing to
/// translate); the tray menu is relabelled by `media::relabel_tray`. Toasts pick the language when they are shown.
pub fn on_language_changed(app: &AppHandle) {
    // The bar is a thread-local of the window's (main) thread: post it there, never wait for it
    // (this runs on a command thread). Without a bar (setting off, test instance) it is a no-op.
    let _ = app.run_on_main_thread(taskbar::relabel);
    // hotkey problems computed at startup (before the UI reported its language) → re-word them
    if let Some(sys) = get() {
        sys.relabel_hotkey_errors();
    }
}

/// Quit for real (Ctrl+Q) — also when «Закрывать в трей» is on. Geometry and session are saved
/// by the `ExitRequested` / `Exit` handlers in lib.rs.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allow_list() {
        assert!(allow_list_has("taskbar,tray", "tray"));
        assert!(allow_list_has(" Taskbar , TRAY ", "taskbar"));
        assert!(!allow_list_has("taskbar,tray", "hotkeys"));
        assert!(!allow_list_has("", "tray"));
    }

    #[test]
    fn defaults_are_quiet() {
        let s = SystemSettings::default();
        assert!(!s.global_hotkeys && !s.close_to_tray && !s.minimize_to_tray && !s.track_notifications && !s.discord && !s.autostart);
        assert!(s.taskbar_progress, "harmless → on");
        assert_eq!(s.global_keys.len(), GLOBAL_ACTIONS.len());
        assert_eq!(s.global_keys["love"], "");
        // every default combo is registrable and distinct
        let on = SystemSettings { global_hotkeys: true, ..s };
        let (plan, errors) = plan_hotkeys(&on);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(plan.len(), 6);
    }

    #[test]
    fn combos_parse_like_the_ui_writes_them() {
        let ca = Modifiers::CONTROL | Modifiers::ALT;
        assert_eq!(parse_combo("Ctrl+Alt+Space"), Ok(Shortcut::new(Some(ca), Code::Space)));
        assert_eq!(parse_combo("Ctrl+Alt+ArrowRight"), Ok(Shortcut::new(Some(ca), Code::ArrowRight)));
        assert_eq!(parse_combo("Ctrl+Alt+R"), Ok(Shortcut::new(Some(ca), Code::KeyR)));
        assert_eq!(parse_combo("Ctrl+Shift+Alt+7"), Ok(Shortcut::new(Some(ca | Modifiers::SHIFT), Code::Digit7)));
        assert_eq!(parse_combo("Ctrl+,"), Ok(Shortcut::new(Some(Modifiers::CONTROL), Code::Comma)));
        assert_eq!(parse_combo("Ctrl++"), Ok(Shortcut::new(Some(Modifiers::CONTROL), Code::Equal)));
        assert_eq!(parse_combo("Alt+F7"), Ok(Shortcut::new(Some(Modifiers::ALT), Code::F7)));
        assert!(parse_combo("Alt+F4").is_err() && parse_combo("Ctrl+C").is_err(), "reserved by every other program");
        assert_eq!(parse_combo("F9"), Ok(Shortcut::new(Some(Modifiers::empty()), Code::F9)), "function keys may stand alone");
        assert_eq!(parse_combo("MediaPlayPause"), Ok(Shortcut::new(Some(Modifiers::empty()), Code::MediaPlayPause)));
        assert!(parse_combo("R").is_err(), "a bare letter would be stolen from every program");
        assert!(parse_combo("Shift+R").is_err());
        assert!(parse_combo("Ctrl+Alt+Б").is_err(), "non-latin key name");
        assert!(parse_combo("").is_err());
        assert!(parse_combo("Hyper+K").is_err());
    }

    #[test]
    fn hotkey_plan_reports_duplicates_and_bad_combos() {
        let mut s = SystemSettings { global_hotkeys: true, ..Default::default() };
        s.global_keys.insert("next".into(), "Ctrl+Alt+P".into()); // same as playPause
        s.global_keys.insert("love".into(), "L".into());
        s.global_keys.insert("prev".into(), String::new());
        let (plan, errors) = plan_hotkeys(&s);
        assert_eq!(plan.iter().map(|(a, _)| *a).collect::<Vec<_>>(), ["playPause", "volUp", "volDown", "toggleWindow"]);
        assert_eq!(errors.keys().map(String::as_str).collect::<Vec<_>>(), ["love", "next"]);
        // master switch off → nothing registered, nothing reported
        let (plan, errors) = plan_hotkeys(&SystemSettings { global_hotkeys: false, ..s });
        assert!(plan.is_empty() && errors.is_empty());
    }

    #[test]
    fn settings_file_roundtrip_and_repair() {
        let dir = std::env::temp_dir().join(format!("riff-system-test-{}", std::process::id()));
        let path = dir.join("system.json");
        assert_eq!(load_settings(&path), SystemSettings::default(), "no file → defaults");
        let mut s = SystemSettings { close_to_tray: true, discord_app_id: "  1234567890123456789 ".into(), ..Default::default() };
        s.global_keys.insert("love".into(), " Ctrl+Alt+L ".into());
        save_settings(&path, &s).unwrap();
        let back = load_settings(&path);
        assert!(back.close_to_tray);
        assert_eq!(back.discord_app_id, "1234567890123456789");
        assert_eq!(back.global_keys["love"], "Ctrl+Alt+L");
        // an older / hand-edited file: unknown action dropped, missing ones get defaults, new fields default
        std::fs::write(&path, r#"{"globalHotkeys":true,"globalKeys":{"next":"Ctrl+Alt+N","bogus":"X"}}"#).unwrap();
        let old = load_settings(&path);
        assert!(old.global_hotkeys && old.taskbar_progress);
        assert_eq!(old.global_keys["next"], "Ctrl+Alt+N");
        assert_eq!(old.global_keys["playPause"], "Ctrl+Alt+P");
        assert!(!old.global_keys.contains_key("bogus"));
        std::fs::write(&path, b"{ not json").unwrap();
        assert_eq!(load_settings(&path), SystemSettings::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tooltip_line() {
        let m = |artist: &str, title: &str| NowMeta { id: 1, title: title.into(), artist: artist.into(), album: String::new() };
        assert_eq!(now_line(&m("Deftones", "Mascara")), "Deftones — Mascara");
        assert_eq!(now_line(&m("", "Mascara")), "Mascara");
        assert_eq!(now_line(&m("Deftones", " ")), "Deftones");
    }

    #[test]
    fn stale_toast_covers_are_removed_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("riff-toast-covers-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("cover-folder.jpg")).unwrap();
        for name in ["cover-a1.jpg", "cover-a2.png", "riff.png", "cover-notes.txt", "other.jpg"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        assert_eq!(remove_toast_covers(&dir), 2);
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["cover-folder.jpg", "cover-notes.txt", "other.jpg", "riff.png"]);
        assert_eq!(remove_toast_covers(&dir.join("missing")), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_id_registration_is_only_kept_while_needed() {
        let d = SystemSettings::default();
        assert!(!System::toast_registration_needed(&d));
        assert!(System::toast_registration_needed(&SystemSettings { track_notifications: true, ..d.clone() }));
        assert!(System::toast_registration_needed(&SystemSettings { close_to_tray: true, ..d.clone() }), "one-time tray hint pending");
        assert!(!System::toast_registration_needed(&SystemSettings { close_to_tray: true, tray_hint_shown: true, ..d }));
    }
}
