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
    // through the state every time (not a `Player` clone): the engine can be replaced (recover.rs)
    let weak = Arc::downgrade(state);
    match Smtc::new(hwnd, move |b| {
        let Some(st) = weak.upgrade() else { return };
        match b {
            MediaButton::Play => st.player.play(),
            MediaButton::Pause => st.player.pause(),
            MediaButton::Stop => st.player.stop(),
            MediaButton::Next => st.player.next(),
            MediaButton::Previous => st.player.prev(),
        }
    }) {
        Ok(s) => {
            *state.smtc.lock() = Some(s);
            let cur = state.player.state();
            sync_smtc(state, &cur, true);
        }
        Err(e) => log::warn!("SMTC unavailable: {e}"),
    }
}

/// Push status/timeline to SMTC (cheap; runs on the engine's event thread). On a track change the
/// metadata + cover (thumbnail decode, maybe embedded art from a slow disk) are set from a
/// short-lived thread so the engine thread never waits on it.
#[cfg(windows)]
pub fn sync_smtc(state: &Arc<AppState>, s: &PlayerState, track_changed: bool) {
    {
        let g = state.smtc.lock();
        let Some(smtc) = g.as_ref() else { return };
        if s.loading && s.status == PlaybackStatus::Playing {
            smtc.set_changing(); // not audible yet: the system flyout must not count time
        } else {
            smtc.set_status(match s.status {
                PlaybackStatus::Playing => Some(true),
                PlaybackStatus::Paused => Some(false),
                PlaybackStatus::Stopped => None,
            });
        }
        smtc.set_timeline(s.position, s.duration);
    }
    if !track_changed {
        return;
    }
    let Some(id) = s.track_id else { return };
    let st = state.clone();
    std::thread::spawn(move || {
        use crate::os::smtc::NowPlayingMeta;
        // negative ids = Spotify tracks (metadata + covers from riff-spotify)
        let sp = riff_spotify::get().filter(|_| id < 0);
        let t = match sp {
            Some(sp) => sp.track(id),
            None if id >= 0 => st.lib.track(id).ok().flatten(),
            None => None,
        };
        let Some(t) = t else { return };
        let cover = t
            .cover_key
            .as_deref()
            .and_then(|k| match sp {
                Some(sp) => sp.cover_bytes(k, 300),
                None => st.lib.cover_bytes(k, 300),
            })
            .map(|(_, b)| b);
        // the track may have changed again while the cover was loading
        if matches!(st.last.lock().track_id, Some(x) if x != id) {
            return;
        }
        if let Some(smtc) = st.smtc.lock().as_ref() {
            let _ = smtc.set_meta(&NowPlayingMeta { title: &t.title, artist: &t.artist, album: &t.album, cover_jpeg: cover });
        }
    });
}

/// Tray icon: left click toggles the window (system.rs); menu with transport + quit.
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
                // in front → hide to the tray, otherwise show + focus
                crate::system::toggle_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}
