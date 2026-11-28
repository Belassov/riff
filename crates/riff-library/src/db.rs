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
//!
//! To add a migration: append a new SQL string to `MIGRATIONS` (never edit old ones).

use anyhow::Result;
use rusqlite::Connection;
use std::path::Path;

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
];

/// Open a connection with Riff's pragmas. `migrate` = run migrations (writer connection only).
pub fn open(path: &Path, migrate: bool) -> Result<Connection> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let mut conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", -16000)?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    if migrate {
        run_migrations(&mut conn)?;
    }
    Ok(conn)
}

fn run_migrations(conn: &mut Connection) -> Result<()> {
    let ver: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate() {
        let v = i as i64 + 1;
        if v <= ver {
            continue;
        }
        let tx = conn.transaction()?;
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
