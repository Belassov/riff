//! SQLite store: connection setup (WAL) and schema migrations keyed by `PRAGMA user_version`.
//!
//! Tables (see README.md for the full description):
//! - `tracks`: one row per playable item. Normal files have `cue_index = 0`; CUE virtual
//!   tracks share the image `path` and have `cue_index = TRACK number`.
//!   Identity = `UNIQUE(path_key, cue_index)` → ids are stable across rescans.
//! - `albums`         grouped albums; identity = `UNIQUE(key)` (group dir + normalized title).
//! - `playlists`      sidebar playlists (normal + auto), ordered by `position`.
//! - `playlist_items` (playlist_id, pos) → track_id.
//! - `waveforms`      track_id → little-endian f32 peaks blob.
//! - `settings`       string key/value.
//! - `album_eq`       album_id → computed Auto-EQ curve + explanation (v3).
//! - `eq_overrides`   ('album'|'track', id) → user Auto-EQ override JSON (v3).
//! - `plays`          listening history: track_id, started_at, seconds_listened, completed (v4).
//!
//! To add a migration: append a new SQL string to `MIGRATIONS` (never edit old ones).
//!
//! Safety net (all in [`open`]):
//! - a database written by a NEWER build (`user_version` above what this build knows) is refused
//!   with [`LibraryOpenError::NewerSchema`] before anything is changed;
//! - before the first pending migration the file is copied with the SQLite backup API to
//!   `library.sqlite.pre-v<N>-<UTC timestamp>.bak` next to it (N = the first version about to be
//!   applied; the newest [`KEEP_BACKUPS`] are kept);
//! - a `dirty` flag in `settings` is set while a writer has the database open and cleared by
//!   [`mark_clean`] (clean shutdown). When it is still set at the next open, the last run did not
//!   end cleanly → `PRAGMA quick_check` runs and a damaged file is reported as
//!   [`LibraryOpenError::Corrupt`] instead of being used;
//! - `journal_size_limit` + [`checkpoint`] (TRUNCATE) keep the `-wal` file from growing;
//! - since v5 `tracks.id` / `albums.id` are AUTOINCREMENT: an id is never handed out twice, so
//!   playlist items, history rows, Auto-EQ overrides, waveforms or a saved queue can never attach
//!   to an unrelated track or album.

use anyhow::Result;
use rusqlite::{Connection, ErrorCode, TransactionBehavior};
use std::path::{Path, PathBuf};

const MIGRATIONS: &[&str] = &[
    // v1
    r#"
    CREATE TABLE tracks (
        id            INTEGER PRIMARY KEY,
        path          TEXT NOT NULL,
        path_key      TEXT NOT NULL,
        cue_index     INTEGER NOT NULL DEFAULT 0,
        cue_path      TEXT,
        cue_sig       TEXT,
        cue_start     REAL,
        cue_end       REAL,
        dir           TEXT NOT NULL DEFAULT '',
        title         TEXT NOT NULL DEFAULT '',
        artist        TEXT NOT NULL DEFAULT '',
        album_artist  TEXT NOT NULL DEFAULT '',
        album         TEXT NOT NULL DEFAULT '',
        album_id      INTEGER NOT NULL DEFAULT 0,
        track_no      INTEGER,
        disc_no       INTEGER,
        year          INTEGER,
        genre         TEXT NOT NULL DEFAULT '',
        duration      REAL NOT NULL DEFAULT 0,
        codec         TEXT NOT NULL DEFAULT '',
        lossless      INTEGER NOT NULL DEFAULT 0,
        sample_rate   INTEGER NOT NULL DEFAULT 0,
        bit_depth     INTEGER,
        channels      INTEGER NOT NULL DEFAULT 2,
        bitrate       INTEGER,
        has_art       INTEGER NOT NULL DEFAULT 0,
        rg_track_gain REAL,
        rg_album_gain REAL,
        rg_track_peak REAL,
        rg_album_peak REAL,
        play_count    INTEGER NOT NULL DEFAULT 0,
        last_played   INTEGER,
        added_at      INTEGER NOT NULL DEFAULT 0,
        loved         INTEGER NOT NULL DEFAULT 0,
        missing       INTEGER NOT NULL DEFAULT 0,
        in_library    INTEGER NOT NULL DEFAULT 1,
        file_mtime    INTEGER NOT NULL DEFAULT 0,
        file_size     INTEGER NOT NULL DEFAULT 0,
        UNIQUE(path_key, cue_index)
    );
    CREATE INDEX tracks_album ON tracks(album_id);

    CREATE TABLE albums (
        id        INTEGER PRIMARY KEY,
        key       TEXT NOT NULL UNIQUE,
        title     TEXT NOT NULL,
        artist    TEXT NOT NULL,
        year      INTEGER,
        dir       TEXT NOT NULL,
        art_path  TEXT,
        art_track TEXT,
        cover_key TEXT NOT NULL DEFAULT '',
        track_ids TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE playlists (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        kind       TEXT NOT NULL DEFAULT 'normal',
        rule       TEXT,
        eq_preset  TEXT,
        position   INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE playlist_items (
        playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        pos         INTEGER NOT NULL,
        track_id    INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, pos)
    );
    CREATE INDEX playlist_items_track ON playlist_items(track_id);

    CREATE TABLE waveforms (
        track_id INTEGER PRIMARY KEY,
        peaks    BLOB NOT NULL
    );

    CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
    "#,
    // v2: computed loudness (EBU R128 → ReplayGain 2.0, -18 LUFS reference). Never written to
    // files; the snapshot falls back to these when the file has no REPLAYGAIN_* tags.
    // `loudness_at` = when analysed (NULL = pending; analysed-but-failed rows keep NULL values).
    r#"
    ALTER TABLE tracks ADD COLUMN loudness_lufs      REAL;
    ALTER TABLE tracks ADD COLUMN rg_calc_track_gain REAL;
    ALTER TABLE tracks ADD COLUMN rg_calc_track_peak REAL;
    ALTER TABLE tracks ADD COLUMN rg_calc_album_gain REAL;
    ALTER TABLE tracks ADD COLUMN rg_calc_album_peak REAL;
    ALTER TABLE tracks ADD COLUMN loudness_at        INTEGER;
    "#,
    // v3: per-album Auto-EQ (tonal balance correction, see autoeq.rs).
    // tracks.spectrum = long-term average spectrum: 31 × f32 LE dBFS (1/3-octave bands 20 Hz–20 kHz),
    // spectrum_secs = gated seconds (weight), spectrum_ver = algorithm version (NULL/older = pending;
    // a failed analysis stores NULL spectrum with the current version so it is not retried).
    // album_eq = computed per-album curve + explanation (rebuilt by `recompute_auto_eq`);
    // eq_overrides = user overrides per album/track (JSON riff_core::AutoEqOverride).
    r#"
    ALTER TABLE tracks ADD COLUMN spectrum      BLOB;
    ALTER TABLE tracks ADD COLUMN spectrum_secs REAL;
    ALTER TABLE tracks ADD COLUMN spectrum_ver  INTEGER;
    CREATE TABLE album_eq (
        album_id    INTEGER PRIMARY KEY,
        cluster     TEXT NOT NULL DEFAULT '',
        spectrum    BLOB,
        curve       TEXT,
        explain     TEXT,
        computed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE eq_overrides (
        kind  TEXT NOT NULL,
        id    INTEGER NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (kind, id)
    );
    "#,
    // v4: listening history (see history.rs). One row per play that passed the scrobble rule
    // (≥ 50 % of the track or ≥ 4 min really listened). `started_at` = unix ms, `completed` = heard
    // to the end. `track_id` 0 = the track row was deleted later (time still counts in totals).
    // Both indexes are covering for the stats queries (range scan by time; first play per track).
    r#"
    CREATE TABLE plays (
        id               INTEGER PRIMARY KEY,
        track_id         INTEGER NOT NULL,
        started_at       INTEGER NOT NULL,
        seconds_listened REAL NOT NULL DEFAULT 0,
        completed        INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX plays_started ON plays(started_at, track_id, seconds_listened);
    CREATE INDEX plays_track ON plays(track_id, started_at);
    "#,
    // v5: ids are never reused. `tracks` and `albums` are rebuilt with AUTOINCREMENT (SQLite then
    // keeps the high-water mark in `sqlite_sequence`; a plain INTEGER PRIMARY KEY hands out
    // max(id)+1, so deleting the newest row and adding another reused its id). Same columns, same
    // ids, same data. References to rows that no longer exist are dropped (they could only ever
    // have matched a wrong row; playlist items are left alone), and the sequences start above
    // every id that is still referenced anywhere.
    r#"
    CREATE TABLE tracks_v5 (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        path          TEXT NOT NULL,
        path_key      TEXT NOT NULL,
        cue_index     INTEGER NOT NULL DEFAULT 0,
        cue_path      TEXT,
        cue_sig       TEXT,
        cue_start     REAL,
        cue_end       REAL,
        dir           TEXT NOT NULL DEFAULT '',
        title         TEXT NOT NULL DEFAULT '',
        artist        TEXT NOT NULL DEFAULT '',
        album_artist  TEXT NOT NULL DEFAULT '',
        album         TEXT NOT NULL DEFAULT '',
        album_id      INTEGER NOT NULL DEFAULT 0,
        track_no      INTEGER,
        disc_no       INTEGER,
        year          INTEGER,
        genre         TEXT NOT NULL DEFAULT '',
        duration      REAL NOT NULL DEFAULT 0,
        codec         TEXT NOT NULL DEFAULT '',
        lossless      INTEGER NOT NULL DEFAULT 0,
        sample_rate   INTEGER NOT NULL DEFAULT 0,
        bit_depth     INTEGER,
        channels      INTEGER NOT NULL DEFAULT 2,
        bitrate       INTEGER,
        has_art       INTEGER NOT NULL DEFAULT 0,
        rg_track_gain REAL,
        rg_album_gain REAL,
        rg_track_peak REAL,
        rg_album_peak REAL,
        play_count    INTEGER NOT NULL DEFAULT 0,
        last_played   INTEGER,
        added_at      INTEGER NOT NULL DEFAULT 0,
        loved         INTEGER NOT NULL DEFAULT 0,
        missing       INTEGER NOT NULL DEFAULT 0,
        in_library    INTEGER NOT NULL DEFAULT 1,
        file_mtime    INTEGER NOT NULL DEFAULT 0,
        file_size     INTEGER NOT NULL DEFAULT 0,
        loudness_lufs      REAL,
        rg_calc_track_gain REAL,
        rg_calc_track_peak REAL,
        rg_calc_album_gain REAL,
        rg_calc_album_peak REAL,
        loudness_at        INTEGER,
        spectrum      BLOB,
        spectrum_secs REAL,
        spectrum_ver  INTEGER,
        UNIQUE(path_key, cue_index)
    );
    INSERT INTO tracks_v5 (id, path, path_key, cue_index, cue_path, cue_sig, cue_start, cue_end, dir, title, artist,
        album_artist, album, album_id, track_no, disc_no, year, genre, duration, codec, lossless, sample_rate,
        bit_depth, channels, bitrate, has_art, rg_track_gain, rg_album_gain, rg_track_peak, rg_album_peak,
        play_count, last_played, added_at, loved, missing, in_library, file_mtime, file_size, loudness_lufs,
        rg_calc_track_gain, rg_calc_track_peak, rg_calc_album_gain, rg_calc_album_peak, loudness_at, spectrum,
        spectrum_secs, spectrum_ver)
    SELECT id, path, path_key, cue_index, cue_path, cue_sig, cue_start, cue_end, dir, title, artist,
        album_artist, album, album_id, track_no, disc_no, year, genre, duration, codec, lossless, sample_rate,
        bit_depth, channels, bitrate, has_art, rg_track_gain, rg_album_gain, rg_track_peak, rg_album_peak,
        play_count, last_played, added_at, loved, missing, in_library, file_mtime, file_size, loudness_lufs,
        rg_calc_track_gain, rg_calc_track_peak, rg_calc_album_gain, rg_calc_album_peak, loudness_at, spectrum,
        spectrum_secs, spectrum_ver
    FROM tracks;
    DROP TABLE tracks;
    ALTER TABLE tracks_v5 RENAME TO tracks;
    CREATE INDEX tracks_album ON tracks(album_id);

    CREATE TABLE albums_v5 (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        key       TEXT NOT NULL UNIQUE,
        title     TEXT NOT NULL,
        artist    TEXT NOT NULL,
        year      INTEGER,
        dir       TEXT NOT NULL,
        art_path  TEXT,
        art_track TEXT,
        cover_key TEXT NOT NULL DEFAULT '',
        track_ids TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO albums_v5 (id, key, title, artist, year, dir, art_path, art_track, cover_key, track_ids)
    SELECT id, key, title, artist, year, dir, art_path, art_track, cover_key, track_ids FROM albums;
    DROP TABLE albums;
    ALTER TABLE albums_v5 RENAME TO albums;

    DELETE FROM sqlite_sequence WHERE name IN ('tracks', 'albums', 'tracks_v5', 'albums_v5');
    INSERT INTO sqlite_sequence (name, seq) VALUES ('tracks', MAX(
        (SELECT COALESCE(MAX(id), 0) FROM tracks),
        (SELECT COALESCE(MAX(track_id), 0) FROM playlist_items),
        (SELECT COALESCE(MAX(track_id), 0) FROM plays),
        (SELECT COALESCE(MAX(track_id), 0) FROM waveforms),
        (SELECT COALESCE(MAX(id), 0) FROM eq_overrides WHERE kind = 'track')));
    INSERT INTO sqlite_sequence (name, seq) VALUES ('albums', MAX(
        (SELECT COALESCE(MAX(id), 0) FROM albums),
        (SELECT COALESCE(MAX(album_id), 0) FROM tracks),
        (SELECT COALESCE(MAX(album_id), 0) FROM album_eq),
        (SELECT COALESCE(MAX(id), 0) FROM eq_overrides WHERE kind <> 'track')));

    DELETE FROM eq_overrides WHERE kind = 'track' AND id NOT IN (SELECT id FROM tracks);
    DELETE FROM eq_overrides WHERE kind <> 'track' AND id NOT IN (SELECT id FROM albums);
    DELETE FROM album_eq WHERE album_id NOT IN (SELECT id FROM albums);
    DELETE FROM waveforms WHERE track_id NOT IN (SELECT id FROM tracks);
    UPDATE plays SET track_id = 0 WHERE track_id <> 0 AND track_id NOT IN (SELECT id FROM tracks);
    "#,
];

/// Schema version this build reads and writes (= number of migrations).
pub const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

/// The SQL that created the schema of a shipped build (tests build "old" databases from it).
#[cfg(test)]
pub(crate) fn shipped_schema(version: usize) -> &'static [&'static str] {
    &MIGRATIONS[..version]
}

/// The migration that rebuilds `tracks` / `albums` (the file is compacted once after it).
const REBUILD_VERSION: i64 = 5;

/// Backups made before migrations that are kept next to the database.
pub const KEEP_BACKUPS: usize = 3;

/// `-wal` is cut back to this size after a checkpoint (SQLite `journal_size_limit`).
const WAL_SIZE_LIMIT: i64 = 1 << 20;

const DIRTY_KEY: &str = "dirty";

/// Why the library database could not be opened. `Library::open` returns it directly; through
/// `anyhow` it survives as `err.downcast_ref::<LibraryOpenError>()`.
#[derive(Debug, Clone, PartialEq)]
pub enum LibraryOpenError {
    /// The file was written by a newer build: its schema version is above what this one knows.
    NewerSchema { found: i64, supported: i64 },
    /// Not a database, a damaged database, or a schema this build cannot work with.
    Corrupt(String),
    /// Another program holds the file (a second Riff, a backup tool, an editor).
    Locked(String),
    /// The file or its folder cannot be read / written (access denied, disk full, missing drive).
    Io(String),
}

impl LibraryOpenError {
    /// Stable machine-readable name for the UI: `newerSchema` / `corrupt` / `locked` / `io`.
    pub fn kind(&self) -> &'static str {
        match self {
            LibraryOpenError::NewerSchema { .. } => "newerSchema",
            LibraryOpenError::Corrupt(_) => "corrupt",
            LibraryOpenError::Locked(_) => "locked",
            LibraryOpenError::Io(_) => "io",
        }
    }
}

impl std::fmt::Display for LibraryOpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LibraryOpenError::NewerSchema { found, supported } => write!(
                f,
                "the library database was written by a newer version of Riff (schema v{found}; this build supports up to v{supported})"
            ),
            LibraryOpenError::Corrupt(d) => write!(f, "the library database is corrupt: {d}"),
            LibraryOpenError::Locked(d) => write!(f, "the library database is locked by another program: {d}"),
            LibraryOpenError::Io(d) => write!(f, "cannot open the library database: {d}"),
        }
    }
}

impl std::error::Error for LibraryOpenError {}

impl From<rusqlite::Error> for LibraryOpenError {
    fn from(e: rusqlite::Error) -> Self {
        let text = e.to_string();
        match e.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked | ErrorCode::FileLockingProtocolFailed) => {
                LibraryOpenError::Locked(text)
            }
            Some(
                ErrorCode::CannotOpen
                | ErrorCode::SystemIoFailure
                | ErrorCode::ReadOnly
                | ErrorCode::PermissionDenied
                | ErrorCode::DiskFull
                | ErrorCode::OutOfMemory
                | ErrorCode::OperationInterrupted,
            ) => LibraryOpenError::Io(text),
            // NotADatabase, DatabaseCorrupt, a schema that does not match the migrations, …
            _ => LibraryOpenError::Corrupt(text),
        }
    }
}

impl From<std::io::Error> for LibraryOpenError {
    fn from(e: std::io::Error) -> Self {
        LibraryOpenError::Io(e.to_string())
    }
}

fn to_open_err(e: anyhow::Error) -> LibraryOpenError {
    match e.downcast::<rusqlite::Error>() {
        Ok(e) => e.into(),
        Err(e) => LibraryOpenError::Corrupt(format!("{e:#}")),
    }
}

/// What [`open_report`] did besides opening (logs, tests, the dev CLI).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OpenReport {
    /// Schema version found before migrating (0 = new file).
    pub version_before: i64,
    /// Backup written before migrating (`None` = nothing to migrate, or a new database).
    pub backup: Option<PathBuf>,
    /// The previous run did not shut down cleanly.
    pub was_dirty: bool,
    /// `quick_check` ran (and passed).
    pub checked: bool,
}

/// Open a connection with Riff's pragmas. `migrate` = this is the writer connection: check the
/// previous shutdown, back up, run migrations, set the dirty flag.
pub fn open(path: &Path, migrate: bool) -> std::result::Result<Connection, LibraryOpenError> {
    open_report(path, migrate).map(|x| x.0)
}

/// [`open`] plus what happened.
pub fn open_report(path: &Path, migrate: bool) -> std::result::Result<(Connection, OpenReport), LibraryOpenError> {
    let mut rep = OpenReport::default();
    crate::fsguard::check(path)?;
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let mut conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    // First real read: fails here for a file that is not a database, or is locked.
    let ver: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    rep.version_before = ver;
    if ver > SCHEMA_VERSION {
        // Nothing has been changed yet (not even the journal mode).
        return Err(LibraryOpenError::NewerSchema { found: ver, supported: SCHEMA_VERSION });
    }
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", -16000)?;
    conn.pragma_update(None, "journal_size_limit", WAL_SIZE_LIMIT)?;
    if migrate {
        if ver >= 1 && get_setting(&conn, DIRTY_KEY).map_err(to_open_err)?.as_deref() == Some("1") {
            rep.was_dirty = true;
            let t = std::time::Instant::now();
            quick_check(&conn)?;
            rep.checked = true;
            log::info!("library db: the previous run did not shut down cleanly; quick_check ok ({} ms)", t.elapsed().as_millis());
        }
        if (1..SCHEMA_VERSION).contains(&ver) {
            rep.backup = Some(backup_before_migration(&conn, path, ver + 1)?);
        }
        run_migrations(&mut conn)?;
        if (1..REBUILD_VERSION).contains(&ver) {
            // v5 copied the two big tables: give the freed pages back instead of carrying a file
            // twice its size around. Best effort — the data is already committed.
            let t = std::time::Instant::now();
            match conn.execute_batch("VACUUM").and_then(|()| conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))) {
                Ok(()) => log::info!("library db: compacted after the table rebuild ({} ms)", t.elapsed().as_millis()),
                Err(e) => log::warn!("library db: compacting after the migration failed (harmless): {e}"),
            }
        }
        set_setting(&conn, DIRTY_KEY, Some("1")).map_err(to_open_err)?;
    }
    Ok((conn, rep))
}

/// `PRAGMA quick_check`: structural check of every page (no index-content cross-check → fast).
pub fn quick_check(conn: &Connection) -> std::result::Result<(), LibraryOpenError> {
    let mut st = conn.prepare("PRAGMA quick_check(20)")?;
    let rows: Vec<String> = st.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
    if rows.len() == 1 && rows[0].eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        Err(LibraryOpenError::Corrupt(format!("integrity check failed: {}", rows.join("; "))))
    }
}

/// Clean shutdown: clear the dirty flag and fold the WAL into the database file.
pub fn mark_clean(conn: &Connection) -> Result<()> {
    set_setting(conn, DIRTY_KEY, Some("0"))?;
    checkpoint(conn)?;
    Ok(())
}

/// `wal_checkpoint(TRUNCATE)`: move the WAL content into the database file and cut the `-wal`
/// file to zero bytes. Returns `false` when a reader was in the way (nothing is lost; a later
/// checkpoint does it). Never waits longer than a moment for other connections.
pub fn checkpoint(conn: &Connection) -> Result<bool> {
    conn.busy_timeout(std::time::Duration::from_millis(250))?;
    let r = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get::<_, i64>(0));
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    Ok(r? == 0)
}

/// `YYYYMMDD-HHMMSS` (UTC) of a unix time in seconds.
fn utc_stamp(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}{m:02}{d:02}-{:02}{:02}{:02}", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn backup_prefix(db: &Path) -> String {
    format!("{}.pre-v", db.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

/// Existing pre-migration backups of `db`, oldest first.
pub fn list_backups(db: &Path) -> Vec<PathBuf> {
    let prefix = backup_prefix(db);
    let Some(dir) = db.parent() else { return vec![] };
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    // `<db>.pre-v<N>-<YYYYMMDD-HHMMSS>[-n].bak` → ordered by the timestamp, then the name
    let mut v: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let rest = name.strip_prefix(&prefix)?.strip_suffix(".bak")?;
            let (ver, stamp) = rest.split_once('-')?;
            let ok = !ver.is_empty() && ver.chars().all(|c| c.is_ascii_digit()) && e.file_type().ok()?.is_file();
            ok.then(|| (format!("{stamp} {name}"), e.path()))
        })
        .collect();
    v.sort();
    v.into_iter().map(|x| x.1).collect()
}

/// Copy the database (SQLite online backup API: a consistent image, WAL content included) to
/// `<db>.pre-v<next>-<timestamp>.bak`, then drop all but the newest [`KEEP_BACKUPS`].
/// A failed backup aborts the open: migrating the only copy of the user's playlists and stats
/// without one is not worth the risk.
fn backup_before_migration(conn: &Connection, db: &Path, next: i64) -> std::result::Result<PathBuf, LibraryOpenError> {
    let t = std::time::Instant::now();
    let stamp = utc_stamp(crate::util::now_ms() / 1000);
    let base = format!("{}{next}-{stamp}", backup_prefix(db));
    let mut dst = db.with_file_name(format!("{base}.bak"));
    let mut n = 1;
    while dst.exists() {
        n += 1;
        dst = db.with_file_name(format!("{base}-{n}.bak"));
    }
    let fail = |what: &str, e: String| LibraryOpenError::Io(format!("backup before migration failed ({what}): {e}"));
    crate::fsguard::check(&dst).map_err(|e| fail("target", e.to_string()))?;
    if let Err(e) = conn.backup(rusqlite::MAIN_DB, &dst, None::<fn(rusqlite::backup::Progress)>) {
        let _ = crate::fsguard::remove_file(&dst);
        return Err(fail("copy", e.to_string()));
    }
    log::info!("library db: backup before migration to v{next}: {} ({} ms)", dst.display(), t.elapsed().as_millis());
    let all = list_backups(db);
    for old in all.iter().take(all.len().saturating_sub(KEEP_BACKUPS)) {
        match crate::fsguard::remove_file(old) {
            Ok(()) => log::info!("library db: removed old backup {}", old.display()),
            Err(e) => log::warn!("library db: cannot remove old backup {}: {e}", old.display()),
        }
    }
    Ok(dst)
}

fn run_migrations(conn: &mut Connection) -> std::result::Result<(), LibraryOpenError> {
    for (i, sql) in MIGRATIONS.iter().enumerate() {
        let v = i as i64 + 1;
        // IMMEDIATE: take the write lock first, then look at the version — two processes opening
        // the same file cannot both run a migration.
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ver: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if ver > SCHEMA_VERSION {
            return Err(LibraryOpenError::NewerSchema { found: ver, supported: SCHEMA_VERSION });
        }
        if v <= ver {
            continue;
        }
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", v)?;
        tx.commit()?;
        log::info!("library db migrated to v{v}");
    }
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(conn.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0)).optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: Option<&str>) -> Result<()> {
    match value {
        Some(v) => conn.execute(
            "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [key, v],
        )?,
        None => conn.execute("DELETE FROM settings WHERE key=?1", [key])?,
    };
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(conn: &Connection) -> i64 {
        conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap()
    }

    /// A database created by a shipped build (v3) must upgrade in place without losing anything.
    #[test]
    fn migrates_v3_database_to_latest() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            for sql in &MIGRATIONS[..3] {
                conn.execute_batch(sql).unwrap();
            }
            conn.pragma_update(None, "user_version", 3).unwrap();
            conn.execute("INSERT INTO tracks(id, path, path_key, title, play_count, loved) VALUES(7, 'C:\\a.flac', 'c:\\a.flac', 'Song', 5, 1)", [])
                .unwrap();
            conn.execute("INSERT INTO playlists(id, name, kind) VALUES('abc', 'Mine', 'normal')", []).unwrap();
            conn.execute("INSERT INTO playlist_items(playlist_id, pos, track_id) VALUES('abc', 0, 7)", []).unwrap();
            conn.execute("INSERT INTO albums(id, key, title, artist, dir) VALUES(1, 'k', 'Album', 'Artist', '')", []).unwrap();
            conn.execute("INSERT INTO eq_overrides(kind, id, value) VALUES('album', 1, '{}')", []).unwrap();
        }
        let conn = open(&path, true).unwrap();
        assert_eq!(version(&conn), MIGRATIONS.len() as i64);
        assert!(MIGRATIONS.len() >= 4);
        // old data intact
        let (title, plays, loved): (String, i64, bool) =
            conn.query_row("SELECT title, play_count, loved FROM tracks WHERE id=7", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((title.as_str(), plays, loved), ("Song", 5, true));
        assert_eq!(conn.query_row("SELECT track_id FROM playlist_items WHERE playlist_id='abc'", [], |r| r.get::<_, i64>(0)).unwrap(), 7);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM eq_overrides", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        // v4: empty history table, usable
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM plays", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        conn.execute("INSERT INTO plays(track_id, started_at, seconds_listened, completed) VALUES(7, 1000, 12.5, 1)", []).unwrap();
        // reopening does not run anything again
        drop(conn);
        let conn = open(&path, true).unwrap();
        assert_eq!(version(&conn), MIGRATIONS.len() as i64);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM plays", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// A database as a shipped build left it: schema `ver`, a few rows in every table.
    fn make_db(path: &Path, ver: usize) {
        let conn = Connection::open(path).unwrap();
        for sql in &MIGRATIONS[..ver] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", ver as i64).unwrap();
        conn.execute_batch(
            "INSERT INTO tracks(id, path, path_key, title, play_count, loved, album_id) VALUES
                (3, 'C:\\a.flac', 'c:\\a.flac', 'A', 5, 1, 2), (7, 'C:\\b.flac', 'c:\\b.flac', 'B', 0, 0, 2),
                (9, 'C:\\img.flac', 'c:\\img.flac', 'C1', 0, 0, 4);
             UPDATE tracks SET cue_index=2, cue_start=61.5, cue_end=90.25 WHERE id=9;
             INSERT INTO albums(id, key, title, artist, dir, cover_key, track_ids) VALUES
                (2, 'k2', 'Album', 'Artist', 'C:\\', 'a2-00000000', '3,7'), (4, 'k4', 'Img', 'Artist', 'C:\\', 'a4-00000000', '9');
             INSERT INTO playlists(id, name, kind) VALUES('abc', 'Mine', 'normal');
             INSERT INTO playlist_items(playlist_id, pos, track_id) VALUES('abc', 0, 7), ('abc', 1, 3), ('abc', 2, 41);
             INSERT INTO waveforms(track_id, peaks) VALUES(3, x'00000000'), (55, x'00000000');
             INSERT INTO settings(key, value) VALUES('roots', '[]');",
        )
        .unwrap();
        if ver >= 2 {
            conn.execute("UPDATE tracks SET loudness_lufs=-9.5, rg_calc_track_gain=-8.5, loudness_at=77 WHERE id=3", []).unwrap();
        }
        if ver >= 3 {
            conn.execute_batch(
                "UPDATE tracks SET spectrum=x'0102', spectrum_secs=12.5, spectrum_ver=1 WHERE id=7;
                 INSERT INTO album_eq(album_id, cluster, curve) VALUES(2, 'rock', '{}'), (30, 'rock', '{}');
                 INSERT INTO eq_overrides(kind, id, value) VALUES('track', 7, '\"off\"'), ('track', 60, '\"off\"'),
                    ('album', 4, '\"off\"'), ('album', 70, '\"off\"');",
            )
            .unwrap();
        }
        if ver >= 4 {
            conn.execute_batch("INSERT INTO plays(track_id, started_at, seconds_listened) VALUES(3, 1000, 10), (80, 2000, 20);").unwrap();
        }
    }

    /// v5 rebuilds `tracks` / `albums` with AUTOINCREMENT: nothing may change, ids included, and
    /// from then on an id is never handed out twice.
    #[test]
    fn v5_keeps_every_row_and_stops_id_reuse() {
        for from in [3usize, 4] {
            let tmp = tempfile::tempdir().unwrap();
            let path = tmp.path().join("library.sqlite");
            make_db(&path, from);
            type Row = (i64, String, i64, i64, Option<f64>, Option<f64>, Option<Vec<u8>>, i64);
            let rows = |c: &Connection| -> Vec<Row> {
                let mut st = c
                    .prepare("SELECT id, title, play_count, cue_index, cue_start, loudness_lufs, spectrum, album_id FROM tracks ORDER BY id")
                    .unwrap();
                let v = st
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)))
                    .unwrap()
                    .collect::<rusqlite::Result<_>>()
                    .unwrap();
                v
            };
            let before = rows(&Connection::open(&path).unwrap());
            let (conn, rep) = open_report(&path, true).unwrap();
            assert_eq!(rep.version_before, from as i64);
            assert_eq!(version(&conn), SCHEMA_VERSION);
            let after = rows(&conn);
            assert_eq!(before, after, "from v{from}");
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM albums"), 2);
            assert_eq!(count(&conn, "SELECT id FROM albums WHERE key='k4'"), 4);
            // playlist items are left alone, even the dangling one
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM playlist_items"), 3);
            // dangling references that could only ever hit a wrong row are gone
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM waveforms"), 1);
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM eq_overrides"), 2);
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM album_eq"), 1);
            // the unique key and the index survived the rebuild
            assert!(conn.execute("INSERT INTO tracks(path, path_key, cue_index) VALUES('x', 'c:\\a.flac', 0)", []).is_err());
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='tracks_album'"), 1);
            // new ids start above everything that was ever referenced (playlist item 41, waveform
            // 55, override 60, play 80 / album_eq 30, override 70) …
            conn.execute("INSERT INTO tracks(path, path_key) VALUES('n1', 'n1')", []).unwrap();
            let n1 = conn.last_insert_rowid();
            assert!(n1 > if from >= 4 { 80 } else { 60 }, "{n1}");
            conn.execute("INSERT INTO albums(key, title, artist, dir) VALUES('n', 'N', 'A', '')", []).unwrap();
            let a1 = conn.last_insert_rowid();
            assert!(a1 > 70, "{a1}");
            // … and deleting the newest row does not free its id (the bug: max(id)+1 was reused)
            conn.execute("DELETE FROM tracks WHERE id=?1", [n1]).unwrap();
            conn.execute("INSERT INTO tracks(path, path_key) VALUES('n2', 'n2')", []).unwrap();
            assert!(conn.last_insert_rowid() > n1);
            conn.execute("DELETE FROM albums WHERE id=?1", [a1]).unwrap();
            conn.execute("INSERT INTO albums(key, title, artist, dir) VALUES('m', 'M', 'A', '')", []).unwrap();
            assert!(conn.last_insert_rowid() > a1);
            if from >= 4 {
                assert_eq!(count(&conn, "SELECT COUNT(*) FROM plays"), 2);
                assert_eq!(count(&conn, "SELECT COUNT(*) FROM plays WHERE track_id=0"), 1, "the dangling play is unlinked, not dropped");
            }
        }
    }

    /// A fresh database gets AUTOINCREMENT ids too.
    #[test]
    fn fresh_database_never_reuses_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let conn = open(&tmp.path().join("library.sqlite"), true).unwrap();
        conn.execute("INSERT INTO tracks(path, path_key) VALUES('a', 'a')", []).unwrap();
        let a = conn.last_insert_rowid();
        conn.execute("DELETE FROM tracks", []).unwrap();
        conn.execute("INSERT INTO tracks(path, path_key) VALUES('b', 'b')", []).unwrap();
        assert!(conn.last_insert_rowid() > a);
    }

    /// The auditor's repro: `user_version = 99` used to open fine.
    #[test]
    fn newer_schema_is_refused_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        make_db(&path, 4);
        Connection::open(&path).unwrap().pragma_update(None, "user_version", 99).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        for migrate in [true, false] {
            match open(&path, migrate) {
                Err(LibraryOpenError::NewerSchema { found: 99, supported }) => assert_eq!(supported, SCHEMA_VERSION),
                other => panic!("expected NewerSchema, got {:?}", other.map(|_| ())),
            }
        }
        assert_eq!(std::fs::read(&path).unwrap(), bytes, "refused before anything was written");
        assert!(list_backups(&path).is_empty(), "no backup, no migration attempt");
        let e = LibraryOpenError::NewerSchema { found: 99, supported: 5 };
        assert_eq!(e.kind(), "newerSchema");
        assert!(e.to_string().contains("newer"));
        // the typed error survives a trip through anyhow
        let any: anyhow::Error = e.clone().into();
        assert_eq!(any.downcast_ref::<LibraryOpenError>(), Some(&e));
    }

    #[test]
    fn garbage_and_sqlite_errors_are_classified() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        std::fs::write(&path, vec![0x5Au8; 8192]).unwrap();
        match open(&path, true) {
            Err(LibraryOpenError::Corrupt(d)) => assert!(d.contains("not a database"), "{d}"),
            other => panic!("expected Corrupt, got {:?}", other.map(|_| ())),
        }
        assert_eq!(std::fs::read(&path).unwrap(), vec![0x5Au8; 8192], "a file that is not ours is not modified");
        let sq = |code: i32| rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), Some("x".into()));
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_BUSY)).kind(), "locked");
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_LOCKED)).kind(), "locked");
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_CORRUPT)).kind(), "corrupt");
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_NOTADB)).kind(), "corrupt");
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_CANTOPEN)).kind(), "io");
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_READONLY)).kind(), "io");
        assert_eq!(LibraryOpenError::from(sq(rusqlite::ffi::SQLITE_FULL)).kind(), "io");
        assert_eq!(LibraryOpenError::from(std::io::Error::from(std::io::ErrorKind::PermissionDenied)).kind(), "io");
        assert!(LibraryOpenError::Locked("x".into()).to_string().contains("locked"));
        assert!(LibraryOpenError::Corrupt("x".into()).to_string().contains("corrupt"));
    }

    /// Another connection holds the write lock while a migration is due: `Locked`, nothing lost.
    #[test]
    fn locked_database_is_a_locked_error() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        make_db(&path, 4);
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN EXCLUSIVE").unwrap();
        // (not through `open`: its 10 s busy timeout is right for the app, too slow for a test)
        let conn = Connection::open(&path).unwrap();
        conn.busy_timeout(std::time::Duration::from_millis(50)).unwrap();
        let e: LibraryOpenError = conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap_err().into();
        assert_eq!(e.kind(), "locked", "{e}");
        other.execute_batch("ROLLBACK").unwrap();
    }

    #[test]
    fn backup_before_migration_keeps_the_newest_three() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        make_db(&path, 4);
        // leftovers of earlier upgrades (+ files that merely look similar and must survive)
        for name in ["library.sqlite.pre-v2-20240101-000000.bak", "library.sqlite.pre-v3-20250101-000000.bak", "library.sqlite.pre-v4-20260101-000000.bak"] {
            std::fs::write(tmp.path().join(name), b"old").unwrap();
        }
        std::fs::write(tmp.path().join("library.sqlite.bad-123"), b"keep").unwrap();
        std::fs::write(tmp.path().join("other.sqlite.pre-v4-20200101-000000.bak"), b"keep").unwrap();
        let (conn, rep) = open_report(&path, true).unwrap();
        let backup = rep.backup.expect("a backup was made");
        let name = backup.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("library.sqlite.pre-v5-") && name.ends_with(".bak"), "{name}");
        assert_eq!(backup.parent(), path.parent());
        // the backup is the database as it was: schema v4, all rows, openable
        {
            let b = Connection::open(&backup).unwrap();
            assert_eq!(version(&b), 4);
            assert_eq!(count(&b, "SELECT COUNT(*) FROM tracks"), 3);
            assert_eq!(count(&b, "SELECT play_count FROM tracks WHERE id=3"), 5);
            assert_eq!(count(&b, "SELECT COUNT(*) FROM playlist_items"), 3);
            assert_eq!(count(&b, "SELECT COUNT(*) FROM plays"), 2);
            assert_eq!(b.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0)).unwrap(), "ok");
        }
        let left: Vec<String> = list_backups(&path).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(left.len(), KEEP_BACKUPS);
        assert!(!left.iter().any(|n| n.contains("pre-v2-")), "the oldest one went: {left:?}");
        assert_eq!(left.last().unwrap(), &name, "ordered oldest → newest");
        assert!(tmp.path().join("library.sqlite.bad-123").is_file());
        assert!(tmp.path().join("other.sqlite.pre-v4-20200101-000000.bak").is_file());
        // nothing to migrate → no further backup
        drop(conn);
        let (_c, rep) = open_report(&path, true).unwrap();
        assert_eq!(rep.backup, None);
        assert_eq!(list_backups(&path).len(), KEEP_BACKUPS);
        // a brand-new database is not backed up either
        let (_c, rep) = open_report(&tmp.path().join("new.sqlite"), true).unwrap();
        assert_eq!((rep.version_before, rep.backup), (0, None));
    }

    #[test]
    fn dirty_flag_runs_the_integrity_check_and_reports_damage() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        {
            let (conn, rep) = open_report(&path, true).unwrap();
            assert!(!rep.was_dirty && !rep.checked);
            for i in 0..3000 {
                conn.execute("INSERT INTO tracks(path, path_key, title) VALUES(?1, ?1, 'some title to fill pages')", [format!("c:\\music\\track {i}.flac")]).unwrap();
            }
            // "crash": the connection goes away without `mark_clean`
        }
        {
            let (conn, rep) = open_report(&path, true).unwrap();
            assert!(rep.was_dirty && rep.checked, "unclean shutdown → quick_check ran (and passed)");
            mark_clean(&conn).unwrap();
        }
        {
            let (conn, rep) = open_report(&path, true).unwrap();
            assert!(!rep.was_dirty && !rep.checked, "clean shutdown → no check");
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM tracks"), 3000);
            // leave it dirty again and fold everything into the main file
            checkpoint(&conn).unwrap();
        }
        // damage pages in the middle of the file
        let mut bytes = std::fs::read(&path).unwrap();
        assert!(bytes.len() > 40 * 4096, "{}", bytes.len());
        for b in &mut bytes[12 * 4096..30 * 4096] {
            *b = 0xA7;
        }
        std::fs::write(&path, &bytes).unwrap();
        match open(&path, true) {
            Err(LibraryOpenError::Corrupt(d)) => assert!(!d.is_empty()),
            other => panic!("expected Corrupt, got {:?}", other.map(|_| ())),
        }
    }

    #[test]
    fn checkpoint_truncates_the_wal() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("library.sqlite");
        let wal = tmp.path().join("library.sqlite-wal");
        let conn = open(&path, true).unwrap();
        for i in 0..500 {
            conn.execute("INSERT INTO tracks(path, path_key) VALUES(?1, ?1)", [format!("t{i}")]).unwrap();
        }
        assert!(std::fs::metadata(&wal).unwrap().len() > 0);
        assert!(checkpoint(&conn).unwrap());
        assert_eq!(std::fs::metadata(&wal).unwrap().len(), 0);
        // the limit is in place for automatic checkpoints as well
        assert_eq!(count(&conn, "PRAGMA journal_size_limit"), WAL_SIZE_LIMIT);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM tracks"), 500);
    }

    #[test]
    fn stamps() {
        assert_eq!(utc_stamp(0), "19700101-000000");
        assert_eq!(utc_stamp(951_782_400), "20000229-000000");
        assert_eq!(utc_stamp(1_795_888_245), "20261128-175045");
    }
}
