//! Tauri shell: wires riff-engine + riff-library to the UI.
//!   commands.rs — invoke handlers (mirror of src/api/tauri.ts)
//!   state.rs    — Library + Player, event fan-out, session persistence
//!   media.rs    — SMTC (media keys / Windows media flyout) + tray
//!   window.rs   — chrome colours, mini mode, explorer, dialogs, ui.json, window.json
//!   analyze.rs  — background analysis: loudness (computed ReplayGain) + spectra → album Auto-EQ
//!   headphones.rs — headphone correction: settings, A/B, AutoEQ index search/download, APO import
//!   listening.rs — similar tracks (radio), auto-continue with similar tracks, smart-shuffle hints
//!   system.rs   — Windows integration («Система» tab): global hotkeys, taskbar buttons/progress, tray
//!                 behaviour, drag overlay events, track toasts, Discord (discord.rs), autostart
//!   testmode.rs — E2E test instance (RIFF_TEST_MODE / RIFF_AUDIO=null), see AGENTS.md §5
//!   os/         — raw Windows APIs

mod analyze;
mod commands;
mod discord;
mod headphones;
mod history;
mod i18n; // UI language: get_system_locale / set_ui_language (dictionaries live in the UI)
mod lifecycle; // startup error screen (DB cannot be opened) + orderly exit
mod listening;
mod logging;
mod media;
mod os;
mod paths_guard; // rules for paths that come from the webview (playlist export)
mod persist; // durable settings files: fsync, .bak, tolerant load
mod recover; // panic hook → riff.log, thread guards, engine restart
mod spotify;
mod state;
mod sleep; // sleep timer (backend: keeps time while the window is hidden)
mod system;
mod testmode;
mod tools;
mod window;
mod wire; // `player:state` without an unchanged context id list

use std::sync::Arc;

use tauri::{Emitter, Manager};

use state::AppState;

/// Serve cover thumbnails: http://riff.localhost/cover/<key>?s=<px>  (custom protocol `riff`).
/// Only album cover keys resolve (key → album row → its art source), so the protocol cannot be
/// used to read arbitrary files.
fn cover_response(app: &tauri::AppHandle, uri: &tauri::http::Uri) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{header, Response, StatusCode};
    let path = uri.path();
    // (byte-based decoder shared with the library: no panic on `%` + a multi-byte character)
    let key = path.strip_prefix("/cover/").map(riff_library::util::percent_decode).filter(|k| !k.is_empty() && k.len() <= 128);
    let size = uri
        .query()
        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("s=")))
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(256)
        .clamp(16, 2048);
    // (no state yet = the backend did not start, see lifecycle.rs: every cover is a 404)
    let st = app.try_state::<Arc<AppState>>();
    // `sp:<hash>` = Spotify image registered by riff-spotify (downloaded once to data/covers/spotify/).
    let bytes = |k: String| if k.starts_with("sp:") { riff_spotify::get()?.cover_bytes(&k, size) } else { st.as_ref()?.lib.cover_bytes(&k, size) };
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

/// Files dropped on the window or passed on the command line (second instance / "Open with").
fn handle_external_files(app: &tauri::AppHandle, paths: Vec<String>, play: bool) {
    if paths.is_empty() {
        return;
    }
    // the backend may not be up (startup error screen): nothing to import into
    let Some(st) = app.try_state::<Arc<AppState>>().map(|s| s.inner().clone()) else { return };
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
                        // the UI shows this context under its own translation of the name (it may be made
                        // here during startup, before the UI has reported its language): contextName.ts
                        source_id: "files".into(),
                        source_name: riff_core::i18n::tr("sources.openedFiles", "Opened files"),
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

/// Everything that needs the library: `AppState` (library + player), SMTC, tray, Windows
/// integration, the startup rescan, the folder watcher, files from the command line.
/// Called on the main thread by `lifecycle::start` — from `setup`, and again from the startup
/// error screen («Повторить» / «Начать с новой базой»). Only opening the library can fail.
fn start_backend(handle: &tauri::AppHandle) -> anyhow::Result<()> {
    let test = testmode::enabled();
    let state = AppState::new(handle.clone())?;
    handle.manage(state.clone());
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

    // Test mode: no SMTC, tray, F2K import or folder watcher (testmode.rs).
    #[cfg(windows)]
    if !test {
        if let Some(h) = handle.get_webview_window("main").as_ref().and_then(window::hwnd) {
            media::init_smtc(&state, h);
        }
    }
    // (a test instance gets a tray only with RIFF_TEST_ALLOW=tray, see system.rs)
    if system::allowed("tray") {
        if let Err(e) = media::init_tray(handle, state.clone()) {
            log::warn!("tray: {e}");
        }
    }
    // Windows integration: global hotkeys, taskbar buttons/progress, tray behaviour, Discord, autostart.
    system::init(handle, &state);
    sleep::init(handle);

    // Startup: UI reads the cached snapshot immediately; refresh in background, then watch folders.
    if !test {
        state.first_run_imports();
    }
    if let Some(io) = testmode::slow_scan_io() {
        state.lib.set_scan_io(io); // test mode: RIFF_TEST_SLOW_DIR_MS
    }
    state.spawn_rescan(false);
    if !test {
        // watching a root on an offline/network drive can block → not on the setup thread
        let w = state.clone();
        std::thread::spawn(move || w.restart_watcher());
    }

    // Files passed on first launch ("Open with Riff").
    let files: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
    handle_external_files(handle, files, true);
    Ok(())
}

/// How long `Riff.exe --quit` waits for the running instance to end: its orderly shutdown is bounded
/// at ≈ 8 s (lifecycle.rs) plus `lifecycle::EXIT_GRACE`.
const QUIT_WAIT: std::time::Duration = std::time::Duration::from_secs(12);

pub fn run() {
    // E2E test mode (RIFF_TEST_MODE=1, see testmode.rs): refuses to start without its own data dir.
    testmode::guard();
    let test = testmode::enabled();
    // Dev builds keep user data in <repo>/Riff/data (gitignored); release uses <exe dir>/data.
    #[cfg(debug_assertions)]
    if std::env::var_os("RIFF_DATA_DIR").is_none() {
        std::env::set_var("RIFF_DATA_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/../data"));
    }
    // `Riff.exe --quit` (updates): hand it to the running instance and wait until that process is gone,
    // so the exe can be replaced as soon as this returns (exit code 1 = still running after the wait).
    // Never builds Tauri here and never touches riff.log.
    if !test && std::env::args().skip(1).any(|a| a == "--quit") {
        if let Some(gone) = os::instance::quit_running(QUIT_WAIT) {
            std::process::exit(if gone { 0 } else { 1 });
        }
    }
    // a second launch only forwards its arguments: it must not rotate the running instance's log
    logging::init(test || !os::instance::other_instance_running());
    recover::install_panic_hook(); // every panic → data/riff.log (the release build has no console)

    // Test instances run next to the user's live one: no single-instance hand-off.
    let builder = if test {
        tauri::Builder::default().plugin(testmode::plugin())
    } else {
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // `Riff.exe --quit` = orderly exit of the running instance (updates: closing the window may only hide it
            // in the tray). Session and geometry are saved by the ExitRequested / Exit handlers, as with Ctrl+Q.
            if args.iter().skip(1).any(|a| a == "--quit") {
                log::info!("single-instance: --quit from a second instance");
                app.exit(0);
                return;
            }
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
            // `--quit` with no instance running: nothing to close, do not start one. (On Windows `run()` has
            // handled `--quit` before Tauri; this and the hand-off in the single-instance callback are the rest.)
            if !test && std::env::args().skip(1).any(|a| a == "--quit") {
                log::info!("startup: --quit and no running instance, exiting");
                std::process::exit(0);
            }
            let handle = app.handle().clone();
            recover::spawn_watchdog(&handle); // engine-thread panics → `engine:status` (recover.rs)
            spotify::init(&handle); // before the Player restores a session with Spotify tracks

            // The window does not depend on the library. Test mode: no window.json (testmode.rs).
            if let Some(w) = app.get_webview_window("main") {
                os::webview::harden(&w); // no F5 / Ctrl+R reload, no browser menu, no zoom keys …
                if test {
                    testmode::setup_window(&w);
                } else {
                    window::restore_window_geom(&w);
                }
            }

            // Library + player + integrations. A failure (corrupt / locked / newer library.sqlite)
            // is NOT fatal: the app starts and the UI shows the startup error screen with
            // «Повторить / Открыть папку данных / Начать с новой базой» (lifecycle.rs).
            if lifecycle::start(&handle).is_none() {
                log::info!("startup: setup done");
            }
            // the UI shows the window after its first paint; if it never gets there, show it anyway
            lifecycle::show_window_fallback(&handle, std::time::Duration::from_secs(15));
            Ok(())
        })
        .on_window_event(system::on_window_event) // tray close/minimize, drag overlay events
        .on_window_event(system::on_window_visibility) // minimize / restore → WebView2 visibility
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
            spotify::spotify_set_enabled,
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
            history::history_stats,
            history::set_history_enabled,
            history::clear_history,
            tools::find_duplicates,
            tools::remove_missing_tracks,
            tools::create_smart_playlist,
            tools::set_playlist_rule,
            tools::duplicate_playlist,
            tools::freeze_playlist,
            tools::unfreeze_playlist,
            commands::get_player_state,
            commands::play_context,
            commands::toggle_play,
            commands::play,
            commands::pause,
            commands::stop,
            commands::next,
            commands::play_up_next,
            commands::prev,
            commands::seek,
            commands::set_volume,
            commands::set_muted,
            commands::set_shuffle,
            commands::set_repeat,
            commands::set_stop_after_current,
            commands::set_queue,
            commands::edit_queue,
            commands::play_next,
            commands::enqueue,
            commands::get_eq,
            commands::set_eq,
            commands::get_audio_settings,
            commands::set_audio_settings,
            commands::list_output_devices,
            commands::set_viz_enabled,
            listening::similar_tracks,
            headphones::get_headphone_settings,
            headphones::set_headphone_settings,
            headphones::set_headphone_bypass,
            headphones::search_headphone_profiles,
            headphones::download_headphone_profile,
            headphones::import_headphone_profile,
            window::load_ui_state,
            window::save_ui_state,
            window::reveal_in_explorer,
            window::pick_save_path,
            lifecycle::get_startup_error,
            lifecycle::startup_retry,
            lifecycle::startup_reset_database,
            lifecycle::startup_restore_backup,
            lifecycle::open_data_folder,
            recover::get_engine_status,
            recover::restart_engine,
            recover::test_fault,
            window::test_window,
            sleep::get_sleep_timer,
            sleep::sleep_start,
            sleep::sleep_extend,
            sleep::sleep_cancel,
            window::set_window_chrome,
            window::set_mini_mode,
            window::pick_folder,
            system::get_system_settings,
            system::set_system_settings,
            system::get_system_status,
            system::ui_ready,
            system::quit_app,
            i18n::get_system_locale,
            i18n::set_ui_language,
            testmode::test_quit,
        ])
        .build(testmode::context(tauri::generate_context!())) // test mode: the window must not take focus
        .expect("error while building Riff")
        .run(|app, event| match event {
            // Orderly exit, once (lifecycle.rs): geometry + UI state + session, audio fade-out,
            // listening history, Spotify. `ExitRequested`: app.exit() (tray «Выход», Ctrl+Q) and the
            // last window closing — the windows still exist here. `Exit` alone is what a Windows
            // logoff / shutdown delivers (tao: WM_ENDSESSION → LoopDestroyed → process exit).
            // When it has finished the single-instance lock is gone and the process has
            // `lifecycle::EXIT_GRACE` left to end by itself (window / WebView2 teardown, threads
            // stuck in slow calls) before the exit watchdog ends it.
            tauri::RunEvent::ExitRequested { .. } => lifecycle::shutdown(app),
            tauri::RunEvent::Exit => {
                lifecycle::shutdown(app);
                testmode::exit_stall(); // test mode: RIFF_TEST_EXIT_STALL_MS
            }
            _ => {}
        });
}
