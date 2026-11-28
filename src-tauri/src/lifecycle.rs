//! App lifecycle: a start that cannot open the library, and the orderly exit.
//!
//! **Start.** If `library.sqlite` cannot be opened (corrupt, locked by another program, written
//! by a newer Riff) or the data folder is not writable, the app still starts: the window comes
//! up and the UI shows a blocking error screen (`src/features/startup/StartupError.tsx`) with
//! «Повторить» (`startup_retry`), «Открыть папку данных» (`open_data_folder`) and «Начать с новой
//! базой» (`startup_reset_database`: the unreadable file is moved aside to
//! `library.sqlite.bad-<unix secs>`, never deleted). `get_startup_error` / event `startup:error`.
//! Until the backend is up no `AppState` is managed, so every library/player command fails with
//! Tauri's "state not managed" error instead of crashing.
//!
//! **Exit.** [`shutdown`] runs once, from `RunEvent::ExitRequested` and `RunEvent::Exit` — the
//! latter is also what a Windows logoff / shutdown produces (tao answers `WM_ENDSESSION` with
//! `LoopDestroyed` and then exits the process; `ExitRequested` is skipped there). Order: stop
//! background work (analysis, scan, watcher) → window geometry + UI state → session (fast, a
//! file) → listening history (a database write, bounded) → engine shutdown (fade-out, device
//! released) → library clean shutdown → Spotify → log. Every step is bounded so a logoff (≈ 5 s
//! budget) never loses the session, which is on disk after the first few milliseconds.
//!
//! **After the shutdown** nothing of ours is left to do, but the process is not gone yet: Tauri
//! still destroys the windows, WebView2 and the tray icon, and worker threads may sit in a slow
//! call (a scan thread in a directory read on a busy disk once kept the process around for 7.6 s
//! after a 0.16 s shutdown). Meanwhile a relaunch would find the single-instance lock, hand its
//! arguments to the dying process and exit — the user double-clicks Riff and nothing happens. So
//! when the shutdown has finished the lock is released at once ([`release_instance_lock`]) and
//! the process gets [`EXIT_GRACE`] to end by itself before [`arm_exit_watchdog`] ends it
//! (`std::process::exit`: everything is on disk by then; no thread is joined, ever).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use riff_core::i18n::{tr, tr_args};
use riff_core::{StartupError, StartupErrorKind};
use tauri::{AppHandle, Emitter, Manager};

use crate::state::AppState;

// ---------------------------------------------------------------------------------------------
// startup
// ---------------------------------------------------------------------------------------------

static ERROR: Mutex<Option<StartupError>> = Mutex::new(None);
static STARTED: AtomicBool = AtomicBool::new(false);
/// One start attempt at a time (setup, retry, reset).
static STARTING: Mutex<()> = Mutex::new(());

/// What went wrong with the database, as riff-library classifies it (`LibraryOpenError::kind`):
/// `corrupt` / `newerSchema` / `locked` / `io`; `other` for anything untyped. For an untyped
/// error the text is sniffed, so a plain SQLite message still gets the right sentence.
pub fn db_reason(typed: Option<&str>, detail: &str) -> &'static str {
    match typed {
        Some("corrupt") => return "corrupt",
        Some("newerSchema") => return "newerSchema",
        Some("locked") => return "locked",
        Some("io") => return "io",
        _ => {}
    }
    let d = detail.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| d.contains(w));
    if has(&["newer version", "newer build"]) {
        "newerSchema"
    } else if has(&["not a database", "malformed", "disk image", "corrupt"]) {
        "corrupt"
    } else if has(&["locked", "busy"]) {
        "locked"
    } else if has(&["readonly", "read-only", "denied", "permission", "отказано"]) { // i18n-ok: matches a Russian Windows error text
        "io"
    } else {
        "other"
    }
}

/// A user-facing sentence for a database reason (`db_reason`), in the UI language.
pub fn describe_db_reason(reason: &str) -> String {
    match reason {
        "newerSchema" => tr("startup.dbNewerSchema", "The library was created by a newer version of Riff — this version can't open it. Update Riff."),
        "corrupt" => tr("startup.dbCorrupt", "The library file is damaged."),
        "locked" => tr("startup.dbLocked", "The library file is in use by another program — maybe another Riff is already running."),
        "io" => tr("startup.dbNoAccess", "No access to the library file."),
        _ => tr("startup.dbFailed", "Couldn't open the library."),
    }
}

fn describe_data_dir() -> String {
    tr("startup.dataDirReadOnly", "Riff's data folder can't be written to.")
}

/// The error with its sentence in the current UI language: the error is usually remembered before
/// the UI has reported its language (startup), so the stored text may be the English default.
fn localized(mut err: StartupError) -> StartupError {
    err.message = match err.kind {
        StartupErrorKind::Database => describe_db_reason(&err.reason),
        StartupErrorKind::DataDir => describe_data_dir(),
    };
    err
}

fn db_error(typed: Option<&str>, detail: String) -> StartupError {
    let db = riff_core::paths::library_db();
    let reason = db_reason(typed, &detail);
    StartupError {
        kind: StartupErrorKind::Database,
        reason: reason.into(),
        message: describe_db_reason(reason),
        detail,
        // a fresh database / a backup helps when the file itself is the problem — not when another
        // program holds it or the disk refuses to be written
        can_reset: db.is_file() && !matches!(reason, "locked" | "io"),
        backup: if matches!(reason, "locked" | "io") { None } else { newest_backup(&db).and_then(|p| Some(p.file_name()?.to_string_lossy().into_owned())) },
        db_path: db.to_string_lossy().into_owned(),
        data_dir: riff_core::paths::data_dir().to_string_lossy().into_owned(),
    }
}

fn data_dir_error(detail: String) -> StartupError {
    StartupError {
        kind: StartupErrorKind::DataDir,
        reason: "io".into(),
        message: describe_data_dir(),
        detail,
        backup: None,
        can_reset: false,
        db_path: riff_core::paths::library_db().to_string_lossy().into_owned(),
        data_dir: riff_core::paths::data_dir().to_string_lossy().into_owned(),
    }
}

/// Bring the backend up (library, player, integrations, background work). Main thread. On
/// failure the error is remembered for the UI and the app keeps running without a backend.
pub fn start(app: &AppHandle) -> Option<StartupError> {
    let _g = STARTING.lock();
    if STARTED.load(Ordering::SeqCst) {
        return None;
    }
    let result = match riff_core::paths::ensure_data_dir() {
        Err(e) => Err(data_dir_error(e.to_string())),
        // a panic while opening (a broken index page can do that) is a startup error too
        Ok(_) => match crate::recover::contain("backend start", || crate::start_backend(app)) {
            Some(Ok(())) => Ok(()),
            Some(Err(e)) => Err(db_error(e.downcast_ref::<riff_library::LibraryOpenError>().map(|t| t.kind()), format!("{e:#}"))),
            None => Err(db_error(None, tr("startup.internalError", "internal error while opening the library (details in riff.log)"))),
        },
    };
    match result {
        Ok(()) => {
            STARTED.store(true, Ordering::SeqCst);
            *ERROR.lock() = None;
            None
        }
        Err(err) => {
            let kind = match err.kind {
                StartupErrorKind::Database => "database",
                StartupErrorKind::DataDir => "dataDir",
            };
            log::error!("startup failed ({kind}/{}): {} — {}", err.reason, err.message, err.detail);
            *ERROR.lock() = Some(err.clone());
            let _ = app.emit("startup:error", &err);
            Some(err)
        }
    }
}

#[tauri::command]
pub fn get_startup_error() -> Option<StartupError> {
    ERROR.lock().clone().map(localized)
}

/// Run `start` on the main thread (window/tray/hotkey setup lives there) and wait for it.
async fn start_on_main(app: AppHandle) -> Result<Option<StartupError>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(start(&app2));
    })
    .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
}

/// «Повторить»: try to start again. Resolves with `null` when the backend is up.
#[tauri::command]
pub async fn startup_retry(app: AppHandle) -> Result<Option<StartupError>, String> {
    log::info!("startup: retry");
    start_on_main(app).await
}

fn with_suffix(p: &Path, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Move `library.sqlite` (and its `-wal` / `-shm`) aside as `library.sqlite.bad-<ts>[…]`.
/// Nothing is deleted except a sidecar that cannot be renamed (a stale `-wal` next to a new
/// database would be replayed into it).
pub fn move_db_aside(db: &Path) -> Result<PathBuf, String> {
    let to = crate::persist::stamped_path(db, "bad");
    std::fs::rename(db, &to)
        .map_err(|e| tr_args("startup.renameFailed", "Couldn't rename {path}: {error}", &[("path", &db.display()), ("error", &e)]))?;
    for ext in ["-wal", "-shm"] {
        let side = with_suffix(db, ext);
        if !side.exists() {
            continue;
        }
        if std::fs::rename(&side, with_suffix(&to, ext)).is_err() && std::fs::remove_file(&side).is_err() {
            let _ = std::fs::rename(&to, db); // put it back: half a move is worse than none
            return Err(tr_args("startup.fileBusy", "The file {path} is in use by another program", &[("path", &side.display())]));
        }
    }
    prune_bad_dbs(db, KEEP_BAD_DBS);
    Ok(to)
}

/// How many `library.sqlite.bad-<ts>` copies (each with its `-wal` / `-shm`) are kept. A library
/// is tens of megabytes; a database that keeps failing would otherwise leave one behind per
/// «Начать с новой базой» / «Восстановить из резервной копии».
const KEEP_BAD_DBS: usize = 2;

/// `<secs>[-<n>]` of a `…bad-<secs>[-<n>][-wal|-shm]` file name → the order it was created in.
fn bad_db_stamp(rest: &str) -> Option<(u64, u32)> {
    let rest = rest.strip_suffix("-wal").or_else(|| rest.strip_suffix("-shm")).unwrap_or(rest);
    let (secs, n) = match rest.split_once('-') {
        Some((s, n)) => (s, n.parse().ok()?),
        None => (rest, 0),
    };
    Some((secs.parse().ok()?, n))
}

/// Delete all but the newest `keep` databases that were moved aside (`move_db_aside`), sidecars
/// included. Only regular files whose name is exactly of that shape are touched.
fn prune_bad_dbs(db: &Path, keep: usize) {
    let (Some(dir), Some(name)) = (db.parent(), db.file_name().and_then(|n| n.to_str())) else { return };
    let prefix = format!("{name}.bad-");
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut found: Vec<((u64, u32), PathBuf)> = rd
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| Some((bad_db_stamp(e.file_name().to_str()?.strip_prefix(&prefix)?)?, e.path())))
        .collect();
    let mut stamps: Vec<(u64, u32)> = found.iter().map(|f| f.0).collect();
    stamps.sort_unstable_by(|a, b| b.cmp(a)); // newest first
    stamps.dedup();
    let Some(&oldest_kept) = stamps.get(keep.saturating_sub(1)).filter(|_| keep > 0) else { return };
    found.retain(|(stamp, _)| *stamp < oldest_kept);
    for (_, p) in found {
        match std::fs::remove_file(&p) {
            Ok(()) => log::info!("startup: removed an old unreadable database copy: {}", p.display()),
            Err(e) => log::warn!("startup: cannot remove {}: {e}", p.display()),
        }
    }
}

/// «Начать с новой базой»: only while the start has failed on the database. The unreadable file
/// is kept as `library.sqlite.bad-<ts>`; then a normal start creates an empty library.
#[tauri::command]
pub async fn startup_reset_database(app: AppHandle) -> Result<Option<StartupError>, String> {
    let moved = tauri::async_runtime::spawn_blocking(|| {
        let _g = STARTING.lock();
        if STARTED.load(Ordering::SeqCst) || !ERROR.lock().as_ref().is_some_and(|e| e.kind == StartupErrorKind::Database) {
            return Err(tr("startup.alreadyOpen", "the library is already open"));
        }
        let db = riff_core::paths::library_db();
        if !db.is_file() {
            return Ok(None);
        }
        move_db_aside(&db).map(Some)
    })
    .await
    .map_err(|e| e.to_string())??;
    match &moved {
        Some(to) => log::warn!("startup: library database moved aside → {}", to.display()),
        None => log::warn!("startup: no database file to move aside"),
    }
    start_on_main(app).await
}

/// The newest backup riff-library made before a schema migration (`library.sqlite.pre-v<N>-<ts>.bak`).
fn newest_backup(db: &Path) -> Option<PathBuf> {
    riff_library::db::list_backups(db).pop()
}

/// Put the newest pre-migration backup in place of the database: the current file (if any) is
/// moved aside as `library.sqlite.bad-<ts>`, the backup is *copied* (it stays where it is) via a
/// temp file + fsync + rename. Returns the backup that was used.
pub fn restore_backup(db: &Path) -> Result<PathBuf, String> {
    let backup = newest_backup(db).ok_or_else(|| tr("startup.noBackup", "No backup found"))?;
    let moved = if db.is_file() { Some(move_db_aside(db)?) } else { None };
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(with_suffix(db, ext)); // (only left when there was no database file)
    }
    let tmp = with_suffix(db, ".restore-tmp");
    let copied = std::fs::copy(&backup, &tmp)
        .and_then(|_| std::fs::OpenOptions::new().write(true).open(&tmp)?.sync_all())
        .and_then(|()| std::fs::rename(&tmp, db));
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&tmp);
        if let Some(bad) = moved {
            let _ = std::fs::rename(bad, db); // back to where we started
        }
        return Err(tr_args("startup.restoreFailed", "Couldn't restore from {path}: {error}", &[("path", &backup.display()), ("error", &e)]));
    }
    Ok(backup)
}

/// «Восстановить из резервной копии»: only while the start has failed on the database. The
/// library then opens the restored copy and migrates it again (making a new backup first).
#[tauri::command]
pub async fn startup_restore_backup(app: AppHandle) -> Result<Option<StartupError>, String> {
    let used = tauri::async_runtime::spawn_blocking(|| {
        let _g = STARTING.lock();
        if STARTED.load(Ordering::SeqCst) || !ERROR.lock().as_ref().is_some_and(|e| e.kind == StartupErrorKind::Database) {
            return Err(tr("startup.alreadyOpen", "the library is already open"));
        }
        restore_backup(&riff_core::paths::library_db())
    })
    .await
    .map_err(|e| e.to_string())??;
    log::warn!("startup: library database restored from {}", used.display());
    start_on_main(app).await
}

/// «Открыть папку данных» (error screen; harmless anywhere). A logged no-op in a test instance.
#[tauri::command]
pub fn open_data_folder() -> Result<(), String> {
    let dir = riff_core::paths::data_dir();
    if crate::testmode::enabled() {
        log::info!("test mode: open_data_folder({}) skipped", dir.display());
        return Ok(());
    }
    if !dir.is_dir() {
        return Err(tr_args("startup.folderMissing", "folder not found: {path}", &[("path", &dir.display())]));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let dir = std::fs::canonicalize(&dir).unwrap_or(dir);
        let shown = dir.to_string_lossy().trim_start_matches(r"\\?\").to_string();
        std::process::Command::new("explorer.exe").raw_arg(format!("\"{shown}\"")).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// window fallback
// ---------------------------------------------------------------------------------------------

static UI_READY: AtomicBool = AtomicBool::new(false);

/// The UI painted its first frame (`ui_ready`).
pub fn mark_ui_ready() {
    UI_READY.store(true, Ordering::SeqCst);
}

/// The window starts hidden and the UI shows it after its first paint. If the UI never gets
/// there (script error before boot, missing bundle) the app would run with no window at all:
/// after `after` show it anyway — a visible broken window beats an invisible process.
///
/// A `--minimized` start (autostart) is hidden on purpose — but only while there is a tray icon
/// to bring the window back with. Without one (the backend did not start: the tray is created
/// after the library has opened) the window is the only way to see what is wrong.
pub fn show_window_fallback(app: &AppHandle, after: Duration) {
    if crate::testmode::enabled() {
        return; // test instances stay hidden
    }
    let app = app.clone();
    let _ = std::thread::Builder::new().name("riff-show-fallback".into()).spawn(move || {
        std::thread::sleep(after);
        if UI_READY.load(Ordering::SeqCst) || stays_hidden(crate::os::autostart::started_minimized(), crate::system::has_tray(&app)) {
            return;
        }
        if let Some(w) = app.get_webview_window("main") {
            if !w.is_visible().unwrap_or(true) {
                log::warn!("the UI did not report its first paint after {} s — showing the window anyway", after.as_secs());
                let _ = w.show();
            }
        }
    });
}

/// A start whose UI never reported its first paint stays hidden only when it was meant to be
/// (`--minimized`) *and* the tray icon is there to open it from.
fn stays_hidden(minimized: bool, has_tray: bool) -> bool {
    minimized && has_tray
}

// ---------------------------------------------------------------------------------------------
// exit
// ---------------------------------------------------------------------------------------------

/// Run `f` on a helper thread and wait at most `limit` for it. `false` = still running (the
/// process is about to end anyway; an SQLite write that is cut off simply rolls back).
fn bounded(what: &str, limit: Duration, f: impl FnOnce() + Send + 'static) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new().name("riff-shutdown".into()).spawn(move || {
        f();
        let _ = tx.send(());
    });
    if spawned.is_err() {
        return false;
    }
    let ok = rx.recv_timeout(limit).is_ok();
    if !ok {
        log::warn!("shutdown: {what} did not finish in {} ms — moving on", limit.as_millis());
    }
    ok
}

/// Orderly exit; idempotent (see the module docs for the order and why).
pub fn shutdown(app: &AppHandle) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let t = Instant::now();
        log::info!("shutdown: begin");
        let state = app.try_state::<Arc<AppState>>().map(|s| s.inner().clone());
        // 1. nothing new starts; passes in flight stop at their next step
        if let Some(st) = &state {
            st.shutting_down.store(true, Ordering::SeqCst);
            st.stop_analyzer();
            st.lib.cancel_scan(); // a scan in flight returns early; it only writes in its last step
            // dropping the watcher may wait for a rescan in flight on its thread → not here
            let watcher = st.watcher.lock().take();
            let _ = std::thread::Builder::new().name("riff-shutdown".into()).spawn(move || drop(watcher));
        }
        // 2. small files first: window geometry, UI state, session
        crate::window::save_window_geom(app);
        if let Err(e) = crate::window::flush_ui_state() {
            log::warn!("shutdown: {e}");
        }
        if let Some(st) = &state {
            crate::sleep::on_exit(st); // a sleep-timer fade in progress: save the volume from before it
            st.save_session();
            st.freeze_session(); // the fade-out below must not be written over what we just saved
            log::info!("shutdown: session saved ({} ms)", t.elapsed().as_millis());
            // 3. listening history: the play that is running right now still counts. Before the
            // engine stops: its final state would end the play through the normal (asynchronous)
            // path, and that write could lose the race with the process exit.
            let s = st.clone();
            bounded("listening history", Duration::from_millis(2000), move || crate::history::flush(&s));
            // 4. audio: `Player::shutdown` fades out instead of cutting the stream mid-waveform (a
            // pop in exclusive mode), releases the device and ends the engine threads (≤ ~0.1 s)
            let s = st.clone();
            bounded("audio engine", Duration::from_millis(1500), move || s.player.shutdown());
            // 4b. library database: fold the WAL into the file and mark the shutdown clean — the
            // next start then skips the integrity check (riff-library `Library::shutdown`)
            let s = st.clone();
            bounded("library", Duration::from_millis(1500), move || s.lib.shutdown());
        }
        // 5. pending Spotify id map / play counts (no-op when unused)
        bounded("spotify", Duration::from_millis(1500), crate::spotify::shutdown);
        log::info!("shutdown: done in {} ms", t.elapsed().as_millis());
        crate::logging::flush();
        // 6. everything is on disk: a relaunch from now on is a fresh start, and what is left
        // of this process (window / WebView2 teardown, threads in slow calls) gets a deadline
        release_instance_lock(app);
        arm_exit_watchdog(EXIT_GRACE, || {
            log::warn!("exit: still running {} ms after the orderly shutdown — ending the process", EXIT_GRACE.as_millis());
            crate::logging::flush();
            std::process::exit(0);
        });
    });
}

/// How long the process may take to end by itself after the orderly shutdown has finished
/// (normally ≈ 0.1 s: windows, WebView2, tray icon).
pub const EXIT_GRACE: Duration = Duration::from_millis(1500);

/// Let go of the single-instance lock (named mutex + message window) now instead of when Tauri
/// gets to its own cleanup: from here on a second start must come up as a new instance, not be
/// forwarded to this one. Main thread (the window was created there). No-op in a test instance
/// (no single-instance plugin) and when called twice.
fn release_instance_lock(app: &AppHandle) {
    if crate::testmode::enabled() {
        return;
    }
    tauri_plugin_single_instance::destroy(app);
}

/// Run `exit` on a helper thread once `grace` has passed — unless the process ended before
/// (the normal case). Returns false if the thread could not be started.
fn arm_exit_watchdog(grace: Duration, exit: impl FnOnce() + Send + 'static) -> bool {
    std::thread::Builder::new()
        .name("riff-exit".into())
        .spawn(move || {
            std::thread::sleep(grace);
            exit();
        })
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_errors_get_a_reason_and_a_readable_sentence() {
        // typed by riff-library → taken as is
        for kind in ["corrupt", "newerSchema", "locked", "io"] {
            assert_eq!(db_reason(Some(kind), "whatever"), kind);
        }
        // untyped: sniffed from the text
        assert_eq!(db_reason(None, "file is not a database"), "corrupt");
        assert_eq!(db_reason(None, "database disk image is malformed"), "corrupt");
        assert_eq!(db_reason(None, "database is locked"), "locked");
        assert_eq!(db_reason(None, "the library database was written by a newer version of Riff (schema v9)"), "newerSchema");
        assert_eq!(db_reason(None, "attempt to write a readonly database"), "io");
        assert_eq!(db_reason(None, "something else"), "other");
        assert_eq!(db_reason(Some("brand new kind"), "something else"), "other");
        assert!(describe_db_reason("corrupt").contains("damaged"));
        assert!(describe_db_reason("locked").contains("in use"));
        assert!(describe_db_reason("newerSchema").contains("newer version"));
        assert!(describe_db_reason("io").contains("access"));
        assert!(describe_db_reason("other").contains("Couldn't"));
    }

    #[test]
    fn a_minimized_start_without_a_tray_icon_is_not_left_invisible() {
        assert!(stays_hidden(true, true), "autostart into the tray: hidden on purpose");
        assert!(!stays_hidden(true, false), "no tray icon (the backend did not start): show the window");
        assert!(!stays_hidden(false, true) && !stays_hidden(false, false), "a normal start is always shown");
    }

    /// The exit watchdog fires once the grace period is over — not before, and off the caller's
    /// thread (the caller is the main thread, which may be the one that is stuck).
    #[test]
    fn exit_watchdog_fires_after_the_grace_period_on_its_own_thread() {
        let (tx, rx) = std::sync::mpsc::channel();
        let me = std::thread::current().id();
        let t = Instant::now();
        assert!(arm_exit_watchdog(Duration::from_millis(120), move || {
            let _ = tx.send((t.elapsed(), std::thread::current().id()));
        }));
        assert!(rx.recv_timeout(Duration::from_millis(60)).is_err(), "fired before the grace period was over");
        let (after, thread) = rx.recv_timeout(Duration::from_secs(10)).expect("the watchdog never fired");
        assert!(after >= Duration::from_millis(120), "fired after {after:?}");
        assert_ne!(thread, me);
        assert!(EXIT_GRACE <= Duration::from_millis(1500), "a relaunch must not wait longer than this for the old process");
    }

    #[test]
    fn bad_database_is_moved_aside_with_its_sidecars() {
        let d = std::env::temp_dir().join(format!("riff-lifecycle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let db = d.join("library.sqlite");
        std::fs::write(&db, b"garbage").unwrap();
        std::fs::write(d.join("library.sqlite-wal"), b"wal").unwrap();
        std::fs::write(d.join("library.sqlite-shm"), b"shm").unwrap();
        let to = move_db_aside(&db).unwrap();
        let name = to.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("library.sqlite.bad-"), "{name}");
        assert_eq!(std::fs::read(&to).unwrap(), b"garbage", "kept, not deleted");
        assert_eq!(std::fs::read(with_suffix(&to, "-wal")).unwrap(), b"wal");
        assert!(with_suffix(&to, "-shm").exists());
        assert!(!db.exists() && !d.join("library.sqlite-wal").exists() && !d.join("library.sqlite-shm").exists());
        // a second bad file in the same second gets its own name
        std::fs::write(&db, b"again").unwrap();
        let to2 = move_db_aside(&db).unwrap();
        assert_ne!(to, to2);
        assert!(move_db_aside(&db).is_err(), "nothing to move");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A database that keeps failing must not fill the data folder: the two newest copies that
    /// were moved aside stay (with their sidecars), older ones go — and nothing else is touched.
    #[test]
    fn only_the_two_newest_bad_databases_are_kept() {
        let d = std::env::temp_dir().join(format!("riff-lifecycle-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let db = d.join("library.sqlite");
        let names = |d: &Path| {
            let mut v: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            v.sort();
            v
        };
        // three older copies (one with sidecars, two from the same second) and unrelated files
        for n in ["library.sqlite.bad-100", "library.sqlite.bad-100-wal", "library.sqlite.bad-100-shm", "library.sqlite.bad-200", "library.sqlite.bad-200-1", "library.sqlite.bad-200-1-wal"] {
            std::fs::write(d.join(n), b"old").unwrap();
        }
        for n in ["library.sqlite.pre-v5-20261128-183000.bak", "library.sqlite.bad-notastamp", "library.sqlite.badly", "audio.json.corrupt-100", "other.sqlite.bad-1"] {
            std::fs::write(d.join(n), b"keep").unwrap();
        }
        std::fs::create_dir_all(d.join("library.sqlite.bad-50")).unwrap(); // a folder is never removed
        assert_eq!(bad_db_stamp("200-1-wal"), Some((200, 1)));
        assert_eq!(bad_db_stamp("200"), Some((200, 0)));
        assert_eq!(bad_db_stamp("x200"), None);
        std::fs::write(&db, b"garbage").unwrap();
        std::fs::write(d.join("library.sqlite-wal"), b"wal").unwrap();
        let to = move_db_aside(&db).unwrap();
        let new = to.file_name().unwrap().to_string_lossy().into_owned();
        let mut want = vec![
            "audio.json.corrupt-100".to_string(),
            "library.sqlite.bad-200-1".into(), // second newest, with its sidecar
            "library.sqlite.bad-200-1-wal".into(),
            "library.sqlite.bad-50".into(),
            "library.sqlite.bad-notastamp".into(),
            "library.sqlite.badly".into(),
            "library.sqlite.pre-v5-20261128-183000.bak".into(),
            new.clone(), // the one just moved aside
            format!("{new}-wal"),
            "other.sqlite.bad-1".into(),
        ];
        want.sort();
        assert_eq!(names(&d), want);
        assert_eq!(std::fs::read(&to).unwrap(), b"garbage");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn newest_backup_replaces_the_bad_database_and_stays_in_place() {
        let d = std::env::temp_dir().join(format!("riff-lifecycle-restore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let db = d.join("library.sqlite");
        assert!(restore_backup(&db).is_err(), "no backup → nothing happens");
        std::fs::write(&db, b"garbage").unwrap();
        std::fs::write(d.join("library.sqlite.pre-v4-20250101-000000.bak"), b"older").unwrap();
        std::fs::write(d.join("library.sqlite.pre-v5-20261128-183000.bak"), b"newest").unwrap();
        std::fs::write(d.join("library.sqlite.bad-1"), b"not a backup").unwrap();
        let used = restore_backup(&db).unwrap();
        assert_eq!(used.file_name().unwrap(), "library.sqlite.pre-v5-20261128-183000.bak");
        assert_eq!(std::fs::read(&db).unwrap(), b"newest");
        assert_eq!(std::fs::read(&used).unwrap(), b"newest", "the backup itself is kept");
        let bad: Vec<_> = std::fs::read_dir(&d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("library.sqlite.bad-") && n != "library.sqlite.bad-1").collect();
        assert_eq!(bad.len(), 1, "the unreadable file was moved aside, not deleted");
        assert_eq!(std::fs::read(d.join(&bad[0])).unwrap(), b"garbage");
        assert!(!d.join("library.sqlite.restore-tmp").exists());
        // no database file at all (deleted by hand) → restore still works
        std::fs::remove_file(&db).unwrap();
        restore_backup(&db).unwrap();
        assert_eq!(std::fs::read(&db).unwrap(), b"newest");
        let _ = std::fs::remove_dir_all(&d);
    }
}
