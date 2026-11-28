//! Tauri shell: wires riff-engine + riff-library to the UI.
//!   commands.rs — invoke handlers (mirror of src/api/tauri.ts)
//!   state.rs    — Library + Player, event fan-out, session persistence
//!   media.rs    — SMTC (media keys / Windows media flyout) + tray
//!   window.rs   — chrome colours, mini mode, explorer, dialogs, ui.json
//!   os/         — raw Windows APIs

mod commands;
mod media;
mod os;
mod state;
mod window;

use std::sync::Arc;

use tauri::{Emitter, Manager};

use state::AppState;

/// Serve cover thumbnails: http://riff.localhost/cover/<key>?s=<px>  (custom protocol `riff`).
fn cover_response(app: &tauri::AppHandle, uri: &tauri::http::Uri) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{header, Response, StatusCode};
    let path = uri.path();
    let key = path.strip_prefix("/cover/").map(percent_decode);
    let size = uri
        .query()
        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("s=")))
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(256);
    let st = app.state::<Arc<AppState>>();
    match key.and_then(|k| st.lib.cover_bytes(&k, size)) {
        Some((mime, bytes)) => Response::builder()
            .header(header::CONTENT_TYPE, mime)
            // Keys are content-hashed → safe to cache forever.
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(bytes)
            .unwrap(),
        None => Response::builder().status(StatusCode::NOT_FOUND).body(Vec::new()).unwrap(),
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
    // Dev builds keep user data in <repo>/Riff/data (gitignored); release uses <exe dir>/data.
    #[cfg(debug_assertions)]
    if std::env::var_os("RIFF_DATA_DIR").is_none() {
        std::env::set_var("RIFF_DATA_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/../data"));
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            window::focus_main(app);
            let files: Vec<String> = args.into_iter().skip(1).filter(|a| !a.starts_with('-')).collect();
            handle_external_files(app, files, true);
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(window::MiniState::default())
        .register_asynchronous_uri_scheme_protocol("riff", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let uri = request.uri().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(cover_response(&app, &uri)));
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let state = AppState::new(handle.clone()).map_err(|e| e.to_string())?;
            app.manage(state.clone());

            if let Some(w) = app.get_webview_window("main") {
                #[cfg(windows)]
                if let Some(h) = window::hwnd(&w) {
                    media::init_smtc(&state, h);
                }
                let _ = w;
            }
            if let Err(e) = media::init_tray(&handle, state.clone()) {
                log::warn!("tray: {e}");
            }

            // Startup: UI reads the cached snapshot immediately; refresh in background, then watch folders.
            state.first_run_imports();
            state.spawn_rescan(false);
            state.restart_watcher();

            // Files passed on first launch ("Open with Riff").
            let files: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
            handle_external_files(&handle, files, true);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                let files = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                handle_external_files(window.app_handle(), files, false);
            }
            tauri::WindowEvent::CloseRequested { .. } => {
                if let Some(st) = window.app_handle().try_state::<Arc<AppState>>() {
                    st.save_session();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_library,
            commands::set_library_roots,
            commands::rescan,
            commands::import_paths,
            commands::get_track_details,
            commands::set_loved,
            commands::get_waveform,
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
            window::load_ui_state,
            window::save_ui_state,
            window::reveal_in_explorer,
            window::set_window_chrome,
            window::set_mini_mode,
            window::pick_folder,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Riff")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(st) = app.try_state::<Arc<AppState>>() {
                    st.save_session();
                }
            }
        });
}
