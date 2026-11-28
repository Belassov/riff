//! Media integration: Windows SMTC (media keys + system media flyout) and the tray icon menu.

use std::sync::Arc;

use riff_core::{PlaybackStatus, PlayerState};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::AppHandle;

use crate::state::AppState;

#[cfg(windows)]
pub fn init_smtc(state: &Arc<AppState>, hwnd: isize) {
    use crate::os::smtc::{MediaButton, Smtc};
    let player = state.player.clone();
    match Smtc::new(hwnd, move |b| match b {
        MediaButton::Play => player.play(),
        MediaButton::Pause => player.pause(),
        MediaButton::Stop => player.stop(),
        MediaButton::Next => player.next(),
        MediaButton::Previous => player.prev(),
    }) {
        Ok(s) => {
            let cur = state.player.state();
            sync_smtc(state, &s, &cur, true);
            *state.smtc.lock() = Some(s);
        }
        Err(e) => log::warn!("SMTC unavailable: {e}"),
    }
}

#[cfg(windows)]
pub fn sync_smtc(state: &AppState, smtc: &crate::os::smtc::Smtc, s: &PlayerState, track_changed: bool) {
    use crate::os::smtc::NowPlayingMeta;
    smtc.set_status(match s.status {
        PlaybackStatus::Playing => Some(true),
        PlaybackStatus::Paused => Some(false),
        PlaybackStatus::Stopped => None,
    });
    if track_changed {
        if let Some(t) = s.track_id.and_then(|id| state.lib.track(id).ok().flatten()) {
            let cover = t.cover_key.as_deref().and_then(|k| state.lib.cover_bytes(k, 300)).map(|(_, b)| b);
            let _ = smtc.set_meta(&NowPlayingMeta { title: &t.title, artist: &t.artist, album: &t.album, cover_jpeg: cover });
        }
    }
    smtc.set_timeline(s.position, s.duration);
}

/// Tray icon: left click shows the window; menu with transport + quit.
pub fn init_tray(app: &AppHandle, state: Arc<AppState>) -> tauri::Result<()> {
    let play = MenuItem::with_id(app, "play", "Пауза / воспроизведение", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Следующий", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "prev", "Предыдущий", true, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Показать Riff", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&play, &prev, &next, &sep, &show, &sep2, &quit])?;
    let st = state.clone();
    TrayIconBuilder::with_id("riff")
        .icon(app.default_window_icon().cloned().expect("icon"))
        .tooltip("Riff")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, ev| match ev.id().as_ref() {
            "play" => st.player.toggle_play(),
            "next" => st.player.next(),
            "prev" => st.player.prev(),
            "show" => crate::window::focus_main(app),
            "quit" => {
                st.save_session();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                crate::window::focus_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}
