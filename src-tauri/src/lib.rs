//! Tauri shell: wires riff-engine + riff-library to the UI.
//!   commands.rs — invoke handlers (mirror of src/api/tauri.ts)
//!   state.rs    — Library + Player, event fan-out, session persistence
//!   media.rs    — SMTC (media keys / Windows media flyout) + tray
//!   window.rs   — chrome colours, mini mode, explorer, dialogs, ui.json, window.json
//!   analyze.rs  — background analysis: loudness (computed ReplayGain) + spectra → album Auto-EQ
//!   headphones.rs — headphone correction: settings, A/B, AutoEQ index search/download, APO import
//!   os/         — raw Windows APIs

mod analyze;
mod commands;
mod headphones;
mod logging;
mod media;
mod os;
mod spotify;
mod state;
mod testmode;
mod window;

use std::sync::Arc;

use tauri::{Emitter, Manager};

use state::AppState;

/// Serve cover thumbnails: http://riff.localhost/cover/<key>?s=<px>  (custom protocol `riff`).
/// Only album cover keys resolve (key → album row → its art source), so the protocol cannot be
/// used to read arbitrary files.
fn cover_response(app: &tauri::AppHandle, uri: &tauri::http::Uri) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{header, Response, StatusCode};
    let path = uri.path();
    let key = path.strip_prefix("/cover/").map(percent_decode).filter(|k| !k.is_empty() && k.len() <= 128);
    let size = uri
        .query()
        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("s=")))
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(256)
        .clamp(16, 2048);
    let st = app.state::<Arc<AppState>>();
    // `sp:<hash>` = Spotify image registered by riff-spotify (downloaded once to data/covers/spotify/).
    let bytes = |k: String| if k.starts_with("sp:") { riff_spotify::get()?.cover_bytes(&k, size) } else { st.lib.cover_bytes(&k, size) };
    match key.and_then(bytes) {
        Some((mime, bytes)) => Response::builder()
            .header(header::CONTENT_TYPE, mime)
            // Keys are content-hashed → safe to cache forever.
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(bytes)
            .unwrap(),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            // a missing cover may appear after a scan (same key) → don't let the webview cache the 404
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Vec::new())
            .unwrap(),
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Files dropped on the window or passed on the command line (second instance / "Open with").
fn handle_external_files(app: &tauri::AppHandle, paths: Vec<String>, play: bool) {
    if paths.is_empty() {
        return;
    }
    let st = app.state::<Arc<AppState>>().inner().clone();
    let app = app.clone();
    std::thread::spawn(move || {
        let (lists, media): (Vec<_>, Vec<_>) =
            paths.into_iter().partition(|p| p.to_lowercase().ends_with(".m3u") || p.to_lowercase().ends_with(".m3u8"));
        if !lists.is_empty() {
            let _ = st.lib.import_playlist_files(&lists.iter().map(std::path::PathBuf::from).collect::<Vec<_>>());
            st.emit_playlists();
        }
        if media.is_empty() {
            return;
        }
        match st.lib.import_paths(&media.iter().map(std::path::PathBuf::from).collect::<Vec<_>>()) {
            Ok(ids) if !ids.is_empty() => {
                st.emit_library();
                if play {
                    st.player.play_context(riff_core::PlayContext {
                        source_id: "files".into(),
                        source_name: "Открытые файлы".into(),
                        track_ids: ids.clone(),
                        index: 0,
                    });
                }
                let _ = app.emit("files:dropped", serde_json::json!({ "trackIds": ids, "play": play }));
            }
            Ok(_) => {}
            Err(e) => log::warn!("import dropped files: {e:#}"),
        }
    });
}

pub fn run() {
    // E2E test mode (RIFF_TEST_MODE=1, see testmode.rs): refuses to start without its own data dir.
    testmode::guard();
    let test = testmode::enabled();
    // Dev builds keep user data in <repo>/Riff/data (gitignored); release uses <exe dir>/data.
    #[cfg(debug_assertions)]
    if std::env::var_os("RIFF_DATA_DIR").is_none() {
        std::env::set_var("RIFF_DATA_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/../data"));
    }
    logging::init();

    // Test instances run next to the user's live one: no single-instance hand-off.
    let builder = if test {
        tauri::Builder::default().plugin(testmode::plugin())
    } else {
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            window::focus_main(app);
            // relative paths are relative to the *second* instance's working directory
            let files: Vec<String> = args
                .into_iter()
                .skip(1)
                .filter(|a| !a.starts_with('-'))
                .map(|a| std::path::Path::new(&cwd).join(a).to_string_lossy().into_owned())
                .collect();
            handle_external_files(app, files, true);
        }))
    };
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(window::MiniState::default())
        .register_asynchronous_uri_scheme_protocol("riff", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let uri = request.uri().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(cover_response(&app, &uri)));
        })
        .setup(move |app| {
            log::info!("startup: setup begins{}", if test { " [TEST MODE]" } else { "" });
            let handle = app.handle().clone();
            spotify::init(&handle); // before the Player restores a session with Spotify tracks
            let state = AppState::new(handle.clone()).map_err(|e| e.to_string())?;
            app.manage(state.clone());
            log::info!("startup: library + player ready");

            // Serialize the snapshot now so the UI's first get_library is served from memory.
            let warm = state.clone();
            std::thread::spawn(move || {
                let t = std::time::Instant::now();
                match warm.snapshot_json() {
                    Ok(j) => log::info!("snapshot ready: {} KB in {} ms", j.len() / 1024, t.elapsed().as_millis()),
                    Err(e) => log::warn!("snapshot: {e:#}"),
                }
            });

            // Test mode: no window.json, SMTC, tray, F2K import or folder watcher (testmode.rs).
            if let Some(w) = app.get_webview_window("main") {
                if test {
                    testmode::setup_window(&w);
                } else {
                    window::restore_window_geom(&w);
                    #[cfg(windows)]
                    if let Some(h) = window::hwnd(&w) {
                        media::init_smtc(&state, h);
                    }
                }
            }
            if !test {
                if let Err(e) = media::init_tray(&handle, state.clone()) {
                    log::warn!("tray: {e}");
                }
            }

            // Startup: UI reads the cached snapshot immediately; refresh in background, then watch folders.
            if !test {
                state.first_run_imports();
            }
            state.spawn_rescan(false);
            if !test {
                // watching a root on an offline/network drive can block → not on the setup thread
                let w = state.clone();
                std::thread::spawn(move || w.restart_watcher());
            }

            // Files passed on first launch ("Open with Riff").
            let files: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
            handle_external_files(&handle, files, true);
            log::info!("startup: setup done");
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                let files = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                handle_external_files(window.app_handle(), files, false);
            }
            tauri::WindowEvent::Focused(true) => {
                static FIRST: std::sync::Once = std::sync::Once::new();
                FIRST.call_once(|| log::info!("startup: window shown (first focus)"));
            }
            tauri::WindowEvent::CloseRequested { .. } if window.label() == "main" => {
                window::save_window_geom(window.app_handle());
                if let Some(st) = window.app_handle().try_state::<Arc<AppState>>() {
                    st.save_session();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            spotify::spotify_status,
            spotify::spotify_login,
            spotify::spotify_cancel_login,
            spotify::spotify_logout,
            spotify::spotify_set_client_id,
            spotify::spotify_set_bitrate,
            spotify::spotify_playlists,
            spotify::spotify_list,
            spotify::spotify_playlist_tracks,
            spotify::spotify_saved_tracks,
            spotify::spotify_saved_albums,
            spotify::spotify_search,
            spotify::spotify_tracks,
            spotify::spotify_known_tracks,
            commands::get_library,
            commands::set_library_roots,
            commands::rescan,
            commands::import_paths,
            commands::get_track_details,
            commands::set_loved,
            commands::get_waveform,
            commands::set_custom_covers,
            commands::analyze_loudness,
            commands::get_analyze_progress,
            commands::get_album_auto_eq,
            commands::set_album_auto_eq_override,
            commands::set_track_auto_eq_override,
            commands::set_auto_eq_settings,
            commands::recompute_auto_eq,
            commands::get_playlists,
            commands::create_playlist,
            commands::rename_playlist,
            commands::delete_playlist,
            commands::set_playlist_tracks,
            commands::set_playlist_order,
            commands::set_playlist_eq_preset,
            commands::import_playlist_files,
            commands::export_playlist,
            commands::get_player_state,
            commands::play_context,
            commands::toggle_play,
            commands::play,
            commands::pause,
            commands::stop,
            commands::next,
            commands::prev,
            commands::seek,
            commands::set_volume,
            commands::set_muted,
            commands::set_shuffle,
            commands::set_repeat,
            commands::set_stop_after_current,
            commands::set_queue,
            commands::play_next,
            commands::enqueue,
            commands::get_eq,
            commands::set_eq,
            commands::get_audio_settings,
            commands::set_audio_settings,
            commands::list_output_devices,
            commands::set_viz_enabled,
            headphones::get_headphone_settings,
            headphones::set_headphone_settings,
            headphones::set_headphone_bypass,
            headphones::search_headphone_profiles,
            headphones::download_headphone_profile,
            headphones::import_headphone_profile,
            window::load_ui_state,
            window::save_ui_state,
            window::reveal_in_explorer,
            window::set_window_chrome,
            window::set_mini_mode,
            window::pick_folder,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Riff")
        .run(|app, event| match event {
            // app.exit() (tray «Выход») skips CloseRequested; windows still exist here
            tauri::RunEvent::ExitRequested { .. } => window::save_window_geom(app),
            tauri::RunEvent::Exit => {
                if let Some(st) = app.try_state::<Arc<AppState>>() {
                    st.save_session();
                }
            }
            _ => {}
        });
}
