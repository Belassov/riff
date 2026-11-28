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

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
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
    } else if has(&["readonly", "read-only", "denied", "permission", "отказано"]) {
        "io"
    } else {
        "other"
    }
}

/// A user-facing sentence for a database reason (`db_reason`).
pub fn describe_db_reason(reason: &str) -> &'static str {
    match reason {
        "newerSchema" => "Библиотека создана более новой версией Riff — эта версия не может её открыть. Обновите Riff.",
        "corrupt" => "Файл библиотеки повреждён.",
        "locked" => "Файл библиотеки занят другой программой — возможно, уже запущен ещё один Riff.",
        "io" => "Нет доступа к файлу библиотеки.",
        _ => "Не удалось открыть библиотеку.",
    }
}

fn db_error(typed: Option<&str>, detail: String) -> StartupError {
    let db = riff_core::paths::library_db();
    let reason = db_reason(typed, &detail);
    StartupError {
        kind: StartupErrorKind::Database,
        reason: reason.into(),
        message: describe_db_reason(reason).into(),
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
        message: "Папка данных Riff недоступна для записи.".into(),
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
            None => Err(db_error(None, "внутренняя ошибка при открытии библиотеки (подробности в riff.log)".into())),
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
    ERROR.lock().clone()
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
    std::fs::rename(db, &to).map_err(|e| format!("Не удалось переименовать {}: {e}", db.display()))?;
    for ext in ["-wal", "-shm"] {
        let side = with_suffix(db, ext);
        if !side.exists() {
            continue;
        }
        if std::fs::rename(&side, with_suffix(&to, ext)).is_err() && std::fs::remove_file(&side).is_err() {
            let _ = std::fs::rename(&to, db); // put it back: half a move is worse than none
            return Err(format!("Файл {} занят другой программой", side.display()));
        }
    }
    Ok(to)
}

/// «Начать с новой базой»: only while the start has failed on the database. The unreadable file
/// is kept as `library.sqlite.bad-<ts>`; then a normal start creates an empty library.
#[tauri::command]
pub async fn startup_reset_database(app: AppHandle) -> Result<Option<StartupError>, String> {
    let moved = tauri::async_runtime::spawn_blocking(|| {
        let _g = STARTING.lock();
        if STARTED.load(Ordering::SeqCst) || !ERROR.lock().as_ref().is_some_and(|e| e.kind == StartupErrorKind::Database) {
            return Err("библиотека уже открыта".to_string());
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
    let backup = newest_backup(db).ok_or("Резервная копия не найдена")?;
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
        return Err(format!("Не удалось восстановить из {}: {e}", backup.display()));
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
            return Err("библиотека уже открыта".to_string());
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
        return Err(format!("папка не найдена: {}", dir.display()));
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
pub fn show_window_fallback(app: &AppHandle, after: Duration) {
    if crate::testmode::enabled() || crate::os::autostart::started_minimized() {
        return; // test instances stay hidden; `--minimized` means hidden on purpose
    }
    let app = app.clone();
    let _ = std::thread::Builder::new().name("riff-show-fallback".into()).spawn(move || {
        std::thread::sleep(after);
        if UI_READY.load(Ordering::SeqCst) {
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
    });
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
        assert!(describe_db_reason("corrupt").contains("повреждён"));
        assert!(describe_db_reason("locked").contains("занят"));
        assert!(describe_db_reason("newerSchema").contains("более новой"));
        assert!(describe_db_reason("io").contains("доступа"));
        assert!(describe_db_reason("other").contains("Не удалось"));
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
