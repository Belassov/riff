//! riff-library — Riff's music library backend: scanner (walkdir + lofty, parallel via rayon),
//! CUE sheets (virtual tracks), SQLite store (WAL), albums, playlists (+ M3U import/export),
//! cover thumbnails, play stats, waveform cache, F2K import, filesystem watcher.
//!
//! Entry point: [`Library`] (`Send + Sync`, share it as `Arc<Library>`).
//! - Writes go through one writer connection (`Mutex<Connection>`); reads use a second
//!   connection, so WAL lets `snapshot()`/`playlists()` run while a scan is writing.
//! - A scan reads tags without holding any DB lock; it only locks the writer for the final
//!   transaction. Only one scan runs at a time (`scan_lock`).
//! - `snapshot()` is cached (`Arc<LibrarySnapshot>`); structural changes invalidate it, while
//!   `set_loved`/`record_play` patch it in place.
//! - The library never emits UI events itself: the Tauri glue emits `library:changed` /
//!   `playlists:changed` after calling mutating methods.
//! - Both connections are only ever locked through `Library::writer` / `Library::reader`: the
//!   calling thread leaves Windows background mode while it holds the lock (`util::Foreground`).
//! - **The music folder is never written.** Every file write / rename / delete of this crate goes
//!   through `fsguard` (the `fs_write_guard`), which refuses targets inside a library root.
//!
//! Module map: `db` (schema/migrations/backup) · `scan` (walk/plan/read) · `rescan` (`Library::scan`,
//! imports, moved-file relink) · `store` (row writes, albums, snapshot) · `cue` · `tags` · `albums`
//! · `covers` · `playlists` · `f2k` · `watch` · `util` · `fsguard` · `loudness` (computed
//! ReplayGain) · `autoeq` (spectra → per-album tonal-balance curves).
//! See README.md for the schema and pipelines.

pub mod albums;
pub mod autoeq;
pub mod covers;
pub mod cue;
pub mod db;
pub mod dupes;
pub mod f2k;
pub mod ffprobe;
pub mod fsguard;
pub mod history;
pub mod loudness;
pub mod mp4box;
pub mod playlists;
mod rescan;
pub mod scan;
pub mod similar;
pub mod store;
pub mod tags;
pub mod tools;
pub mod util;
pub mod watch;

#[cfg(test)]
pub(crate) mod testutil;

pub use autoeq::{AnalysisJob, AnalysisTrack, AutoEqPick, TrackSpectrum};
pub use db::{LibraryOpenError, OpenReport};
pub use f2k::{F2kImportReport, F2kPlaylistReport};
pub use loudness::{LoudnessJob, LoudnessTrack, TrackLoudness};
pub use playlists::M3uImportStats;
pub use scan::{ScanCancelled, ScanIo, ScanReport};
pub use watch::RootWatcher;

use anyhow::{anyhow, Result};
use covers::{ArtSource, CustomCovers};
use parking_lot::{Mutex, MutexGuard, RwLock};
use rayon::prelude::*;
use riff_core::{LibrarySnapshot, Playlist, PlaylistId, ScanPhase, ScanProgress, Track, TrackDetails, TrackId};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use util::{path_key, Foreground};

/// Where the library keeps its files. `Default` = riff_core::paths (portable data dir).
#[derive(Debug, Clone)]
pub struct LibraryPaths {
    pub db: PathBuf,
    pub covers_cache: PathBuf,
    pub custom_covers: PathBuf,
}

impl Default for LibraryPaths {
    fn default() -> Self {
        LibraryPaths {
            db: riff_core::paths::library_db(),
            covers_cache: riff_core::paths::covers_cache_dir(),
            custom_covers: riff_core::paths::custom_covers_dir(),
        }
    }
}

impl LibraryPaths {
    /// Everything inside one folder (tests, `riff-scan --db`).
    pub fn in_dir(dir: &Path) -> Self {
        LibraryPaths { db: dir.join("library.sqlite"), covers_cache: dir.join("covers"), custom_covers: dir.join("custom_covers") }
    }
}

/// What the audio engine needs to play a track.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackSource {
    pub id: TrackId,
    pub path: PathBuf,
    /// CUE virtual track bounds (seconds in the image file). `cue_end = None` → play to EOF.
    pub cue_start: Option<f64>,
    pub cue_end: Option<f64>,
    pub duration: f64,
    pub codec: String,
    pub sample_rate: u32,
    pub rg_track_gain: Option<f32>,
    pub rg_album_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
    pub rg_album_peak: Option<f32>,
}

type SnapPair = (Arc<LibrarySnapshot>, Arc<HashMap<TrackId, usize>>);

struct SnapCache {
    snap: Arc<LibrarySnapshot>,
    index: Arc<HashMap<TrackId, usize>>,
}

/// A locked connection, handed out by `Library::writer` / `Library::reader` only. The calling
/// thread is out of Windows background mode for as long as it holds the lock (see
/// [`util::Foreground`]); the lock is released first, then the mode is restored.
pub(crate) struct Conn<'a> {
    conn: MutexGuard<'a, Connection>,
    _fg: Foreground,
}

impl std::ops::Deref for Conn<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        &self.conn
    }
}

impl std::ops::DerefMut for Conn<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }
}

/// `art_memo` is cleared when it grows past this (keys come from the UI; bogus ones are memoized
/// as "no art" too).
const ART_MEMO_MAX: usize = 16_384;

/// A `-wal` file larger than this is folded into the database when the library is idle.
const WAL_CHECKPOINT_BYTES: u64 = 1 << 20;

pub struct Library {
    paths: LibraryPaths,
    write: Mutex<Connection>,
    read: Mutex<Connection>,
    snap: RwLock<Option<SnapCache>>,
    gen: AtomicU64,
    build_lock: Mutex<()>,
    scan_lock: Mutex<()>,
    custom: RwLock<Arc<CustomCovers>>,
    custom_on: AtomicBool,
    art_memo: Mutex<HashMap<(String, bool), Option<ArtSource>>>,
    /// Auto-EQ curves + overrides for the resolver (lazy; dropped on change).
    auto_eq: RwLock<Option<Arc<autoeq::AutoEqCache>>>,
    /// Feature matrix for similar tracks / radio (lazy; keyed by a DB fingerprint), see similar.rs.
    similar: similar::SimilarCache,
    /// Library tools (history version + stats cache), see tools.rs.
    tools: tools::ToolsState,
    /// This library's entry in the `fs_write_guard` registry (own folders + library roots).
    guard: fsguard::Registration,
    /// File-system access of the scanner (replaceable for fault injection).
    scan_io: RwLock<Arc<dyn ScanIo>>,
    /// `cancel_scan` was called for the scan in flight.
    cancel: AtomicBool,
    /// `shutdown` ran (clean flag written).
    closed: AtomicBool,
    open_report: OpenReport,
}

fn progress_of(phase: ScanPhase, done: u64, total: u64, current: Option<String>) -> ScanProgress {
    ScanProgress { phase, done, total, current_path: current }
}

fn open_err(e: anyhow::Error) -> LibraryOpenError {
    match e.downcast::<rusqlite::Error>() {
        Ok(e) => e.into(),
        Err(e) => LibraryOpenError::Corrupt(format!("{e:#}")),
    }
}

impl Library {
    /// Open (or create) the library at the default portable location.
    pub fn open_default() -> std::result::Result<Self, LibraryOpenError> {
        Self::open(LibraryPaths::default())
    }

    /// Open (or create + migrate) a library. Creates the built-in auto playlists on first run.
    ///
    /// Fails with a typed [`LibraryOpenError`] (it converts into `anyhow::Error` with `?` and can
    /// be recovered with `downcast_ref`): a database from a newer build, a corrupt or locked file,
    /// an I/O problem. Before a schema migration the database is backed up next to itself; after
    /// an unclean shutdown it is checked first (see `db.rs`).
    pub fn open(paths: LibraryPaths) -> std::result::Result<Self, LibraryOpenError> {
        // Own folders first: from here on every file write of this library is judged by the guard.
        let db_dir = paths.db.parent().map(Path::to_path_buf).unwrap_or_default();
        let guard = fsguard::register(&[&db_dir, &paths.covers_cache, &paths.custom_covers]);
        let (write, open_report) = db::open_report(&paths.db, true)?;
        let read = db::open(&paths.db, false)?;
        playlists::ensure_auto_playlists(&write).map_err(open_err)?;
        let custom_on = db::get_setting(&write, "custom_covers").map_err(open_err)?.map(|v| v != "0" && v != "false").unwrap_or(true);
        let roots: Vec<String> =
            db::get_setting(&write, "roots").map_err(open_err)?.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        guard.set_roots(fsguard::RootSlot::Stored, &roots);
        // The database itself must not live inside the music folder either.
        fsguard::check(&paths.db)?;
        let custom = Arc::new(CustomCovers::load(&paths.custom_covers));
        Ok(Library {
            paths,
            write: Mutex::new(write),
            read: Mutex::new(read),
            snap: RwLock::new(None),
            gen: AtomicU64::new(1),
            build_lock: Mutex::new(()),
            scan_lock: Mutex::new(()),
            custom: RwLock::new(custom),
            custom_on: AtomicBool::new(custom_on),
            art_memo: Mutex::new(HashMap::new()),
            auto_eq: RwLock::new(None),
            similar: Default::default(),
            tools: Default::default(),
            guard,
            scan_io: RwLock::new(Arc::new(scan::RealIo)),
            cancel: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            open_report,
        })
    }

    pub fn paths(&self) -> &LibraryPaths {
        &self.paths
    }

    /// What opening did: schema version found, backup written before migrating, whether the
    /// previous run ended uncleanly and the integrity check ran.
    pub fn open_report(&self) -> &OpenReport {
        &self.open_report
    }

    /// The writer connection, locked (the thread leaves background mode first).
    pub(crate) fn writer(&self) -> Conn<'_> {
        let fg = Foreground::enter();
        Conn { conn: self.write.lock(), _fg: fg }
    }

    /// The reader connection, locked (the thread leaves background mode first).
    pub(crate) fn reader(&self) -> Conn<'_> {
        let fg = Foreground::enter();
        Conn { conn: self.read.lock(), _fg: fg }
    }

    fn invalidate(&self) {
        {
            // generation bump and cache drop are one step for `cache()` (which re-checks the
            // generation under the same lock before it stores a freshly built snapshot)
            let mut g = self.snap.write();
            self.gen.fetch_add(1, Ordering::SeqCst);
            *g = None;
        }
        self.art_memo.lock().clear();
    }

    // ------------------------------------------------------------ maintenance & shutdown

    /// Size of the `-wal` file in bytes (0 = none).
    pub fn wal_size(&self) -> u64 {
        let mut p = self.paths.db.clone().into_os_string();
        p.push("-wal");
        std::fs::metadata(PathBuf::from(p)).map(|m| m.len()).unwrap_or(0)
    }

    /// Fold the write-ahead log into the database file and truncate it (`wal_checkpoint(TRUNCATE)`).
    /// Cheap when the log is empty. Returns `false` when another connection was reading and the
    /// log could not be reset this time.
    pub fn checkpoint(&self) -> Result<bool> {
        let w = self.writer();
        // our own reader must not be in the middle of a statement; another thread's read simply
        // makes this a partial checkpoint
        let _r = self.read.try_lock();
        db::checkpoint(&w)
    }

    /// Idle-time maintenance (after a scan, after an analysis pass, on a timer if the glue likes):
    /// checkpoint when the `-wal` file has grown past 1 MB. Errors are logged, never returned.
    pub fn maintain(&self) {
        let size = self.wal_size();
        if size > WAL_CHECKPOINT_BYTES {
            match self.checkpoint() {
                Ok(done) => log::debug!("library db: checkpoint of a {} KB wal (complete: {done})", size / 1024),
                Err(e) => log::warn!("library db: checkpoint failed: {e:#}"),
            }
        }
    }

    /// Clean shutdown: fold the WAL into the database, truncate it and clear the dirty flag, so
    /// the next start skips the integrity check. Idempotent; also runs when the `Library` is
    /// dropped. Call it from the app's exit path (a process that exits without dropping the
    /// library would otherwise look like a crash to the next start — harmless, but the next open
    /// then runs `quick_check`).
    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let w = self.writer();
        let _r = self.read.try_lock();
        if let Err(e) = db::mark_clean(&w) {
            log::warn!("library db: clean shutdown failed: {e:#}");
        }
    }

    // ------------------------------------------------------------ settings & roots

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        db::get_setting(&self.reader(), key)
    }

    /// Set (`Some`) or delete (`None`) a setting. `custom_covers` = "1"/"0" toggles stylized covers.
    pub fn set_setting(&self, key: &str, value: Option<&str>) -> Result<()> {
        db::set_setting(&self.writer(), key, value)?;
        if key == "custom_covers" {
            self.custom_on.store(value.map(|v| v != "0" && v != "false").unwrap_or(true), Ordering::SeqCst);
            self.invalidate();
        }
        Ok(())
    }

    /// Library roots (folders being indexed).
    pub fn roots(&self) -> Result<Vec<String>> {
        Ok(self.get_setting("roots")?.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default())
    }

    /// Replace the roots. Does not scan — call `rescan` afterwards.
    pub fn set_roots(&self, roots: &[String]) -> Result<()> {
        let mut clean: Vec<String> = Vec::new();
        for r in roots {
            let r = r.trim().trim_end_matches(['\\', '/']).to_string();
            let r = if r.ends_with(':') { format!("{r}\\") } else { r };
            if !r.is_empty() && !clean.iter().any(|c| path_key(c) == path_key(&r)) {
                clean.push(r);
            }
        }
        // Riff's own data folders are not music folders: with one of them as a root every write
        // into it would (rightly) be refused by the write guard — covers could not be cached, and
        // a database sitting directly in a root could not be opened again.
        for r in &clean {
            let rk = path_key(&util::absolutize(Path::new(r)).to_string_lossy());
            let own = [self.paths.db.parent().unwrap_or(Path::new("")), &self.paths.covers_cache, &self.paths.custom_covers];
            if let Some(o) = own.iter().find(|o| path_key(&util::absolutize(o).to_string_lossy()) == rk) {
                return Err(anyhow!("{} is Riff's own data folder and cannot be a library folder", o.display()));
            }
        }
        self.guard.set_roots(fsguard::RootSlot::Stored, &clean);
        db::set_setting(&self.writer(), "roots", Some(&serde_json::to_string(&clean)?))?;
        self.invalidate();
        Ok(())
    }

    // ------------------------------------------------------------ snapshot & tracks

    fn root_list(&self) -> Vec<String> {
        self.roots().unwrap_or_default()
    }

    /// Snapshot version: changes whenever the snapshot content changes (invalidation or in-place
    /// patch). The glue uses it to cache the serialized JSON.
    pub fn generation(&self) -> u64 {
        self.gen.load(Ordering::SeqCst)
    }

    fn cache(&self) -> Result<SnapPair> {
        if let Some(c) = self.snap.read().as_ref() {
            return Ok((c.snap.clone(), c.index.clone()));
        }
        // building holds `build_lock` (+ the reader): not in background mode
        let _fg = Foreground::enter();
        let _b = self.build_lock.lock();
        if let Some(c) = self.snap.read().as_ref() {
            return Ok((c.snap.clone(), c.index.clone()));
        }
        let gen = self.gen.load(Ordering::SeqCst);
        let custom = self.custom.read().clone();
        let roots = self.root_list();
        let snap = {
            let conn = self.reader();
            store::load_snapshot(&conn, roots, self.custom_on.load(Ordering::SeqCst).then_some(&*custom))?
        };
        let index: HashMap<TrackId, usize> = snap.tracks.iter().enumerate().map(|(i, t)| (t.id, i)).collect();
        let (snap, index) = (Arc::new(snap), Arc::new(index));
        {
            // check + store under the lock that `invalidate` / `patch_tracks` bump the generation under
            let mut g = self.snap.write();
            if self.gen.load(Ordering::SeqCst) == gen {
                *g = Some(SnapCache { snap: snap.clone(), index: index.clone() });
            }
        }
        Ok((snap, index))
    }

    /// Full library snapshot (cached; cheap to call repeatedly).
    pub fn snapshot(&self) -> Result<Arc<LibrarySnapshot>> {
        Ok(self.cache()?.0)
    }

    pub fn track(&self, id: TrackId) -> Result<Option<Track>> {
        let (s, idx) = self.cache()?;
        Ok(idx.get(&id).map(|i| s.tracks[*i].clone()))
    }

    /// Is there a track row with this id? (No clone of the track.)
    pub fn exists(&self, id: TrackId) -> Result<bool> {
        Ok(self.cache()?.1.contains_key(&id))
    }

    /// Look at one track without cloning it.
    pub fn with_track<T>(&self, id: TrackId, f: impl FnOnce(&Track) -> T) -> Result<Option<T>> {
        let (s, idx) = self.cache()?;
        Ok(idx.get(&id).map(|i| f(&s.tracks[*i])))
    }

    /// Patch cached tracks in place (no rebuild from the database). One generation bump and at
    /// most one copy of the snapshot (only when somebody else still holds the old `Arc`) for the
    /// whole batch.
    fn patch_tracks(&self, ids: &[TrackId], mut f: impl FnMut(&mut Track)) {
        let mut g = self.snap.write();
        // Also makes a snapshot being built concurrently (from pre-patch rows) not get cached.
        self.gen.fetch_add(1, Ordering::SeqCst);
        if let Some(c) = g.as_mut() {
            let hits: Vec<usize> = ids.iter().filter_map(|id| c.index.get(id).copied()).collect();
            if !hits.is_empty() {
                let snap = Arc::make_mut(&mut c.snap);
                for i in hits {
                    f(&mut snap.tracks[i]);
                }
            }
        }
    }

    /// Patch one cached track in place.
    fn patch_track(&self, id: TrackId, f: impl FnOnce(&mut Track)) {
        let mut f = Some(f);
        self.patch_tracks(&[id], |t| {
            if let Some(f) = f.take() {
                f(t)
            }
        });
    }

    /// Everything the engine needs to open the track.
    pub fn resolve_source(&self, id: TrackId) -> Result<Option<TrackSource>> {
        self.with_track(id, |t| TrackSource {
            id,
            path: PathBuf::from(&t.path),
            cue_start: t.cue_start,
            cue_end: t.cue_end,
            duration: t.duration,
            codec: t.codec.clone(),
            sample_rate: t.sample_rate,
            rg_track_gain: t.rg_track_gain,
            rg_album_gain: t.rg_album_gain,
            rg_track_peak: t.rg_track_peak,
            rg_album_peak: t.rg_album_peak,
        })
    }

    /// Track + all raw tags (re-read from the file) + file size/mtime.
    pub fn track_details(&self, id: TrackId) -> Result<TrackDetails> {
        let track = self.track(id)?.ok_or_else(|| anyhow!("track not found: {id}"))?;
        let p = Path::new(&track.path);
        let mut tags = tags::read_raw_tags(p);
        let (cue_path, cue_index): (Option<String>, i64) = self.reader().query_row(
            "SELECT cue_path, cue_index FROM tracks WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if let Some(c) = cue_path {
            tags.insert("CUESHEET_FILE".into(), vec![c]);
            if cue_index > 0 {
                tags.insert("CUESHEET_TRACK".into(), vec![cue_index.to_string()]);
            }
        }
        let (mtime, size, _) = util::file_stat(p).unwrap_or((0, 0, 0));
        Ok(TrackDetails { track, tags, file_size: size, modified_at: mtime })
    }

    pub fn set_loved(&self, id: TrackId, loved: bool) -> Result<()> {
        self.writer().execute("UPDATE tracks SET loved=?2 WHERE id=?1", params![id, loved])?;
        self.patch_track(id, |t| t.loved = loved);
        Ok(())
    }

    /// Count a play that happened now: `play_count += 1`, `last_played = now`.
    /// (The app calls [`record_play_at`](Self::record_play_at) when a play *counts* — the scrobble
    /// rule of `history::counts_as_play` — not when a track merely starts.)
    pub fn record_play(&self, id: TrackId) -> Result<()> {
        self.record_play_at(id, util::now_ms()).map(|_| ())
    }

    /// Count a play that began at `at` (unix ms): `play_count += 1`; `last_played` moves forward
    /// to `at` (never backwards — plays can be reported out of order). Returns whether the track
    /// exists.
    pub fn record_play_at(&self, id: TrackId, at: i64) -> Result<bool> {
        let n = self.writer().execute(
            "UPDATE tracks SET play_count=play_count+1, last_played=MAX(COALESCE(last_played, 0), ?2) WHERE id=?1",
            params![id, at],
        )?;
        self.patch_track(id, |t| {
            t.play_count += 1;
            t.last_played = Some(t.last_played.unwrap_or(0).max(at));
        });
        Ok(n > 0)
    }

    // ------------------------------------------------------------ waveforms

    pub fn get_waveform(&self, id: TrackId) -> Result<Option<Vec<f32>>> {
        let b: Option<Vec<u8>> =
            self.reader().query_row("SELECT peaks FROM waveforms WHERE track_id=?1", [id], |r| r.get(0)).optional()?;
        Ok(b.map(|b| b.as_chunks::<4>().0.iter().map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()))
    }

    /// Cache the waveform of an existing track (an id that is gone by now is ignored — nothing
    /// may be stored under an id no row owns).
    pub fn put_waveform(&self, id: TrackId, peaks: &[f32]) -> Result<()> {
        let b: Vec<u8> = peaks.iter().flat_map(|v| v.to_le_bytes()).collect();
        self.writer().execute(
            "INSERT INTO waveforms(track_id, peaks) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM tracks WHERE id=?1)
             ON CONFLICT(track_id) DO UPDATE SET peaks=excluded.peaks",
            params![id, b],
        )?;
        Ok(())
    }

    // ------------------------------------------------------------ covers

    /// Which source a cover key resolves to (memoized; respects the `custom_covers` setting).
    /// The key itself says whether it is a custom cover (`…-c<hash>`, see
    /// `store::custom_cover_key`), so a URL always maps to the same image.
    pub fn cover_source(&self, key: &str) -> Option<ArtSource> {
        let custom_on = store::is_custom_cover_key(key);
        let mk = (key.to_string(), custom_on);
        if let Some(v) = self.art_memo.lock().get(&mk) {
            return v.clone();
        }
        let id: i64 = key.strip_prefix('a')?.split('-').next()?.parse().ok()?;
        let info = store::album_art_info(&self.reader(), id).ok().flatten();
        let src = info.and_then(|i| {
            let custom = if custom_on { self.custom.read().lookup(&i.artist, &i.title).map(ArtSource::Custom) } else { None };
            custom.or(i.art_path.map(|p| ArtSource::File(p.into()))).or(i.art_track.map(|p| ArtSource::Embedded(p.into())))
        });
        let mut memo = self.art_memo.lock();
        if memo.len() >= ART_MEMO_MAX {
            memo.clear();
        }
        memo.insert(mk, src.clone());
        src
    }

    /// Cover thumbnail for `cover_key` at ≥ `size` px (bucketed, cached on disk).
    /// Returns `(mime, bytes)`; `None` = no art (UI draws a placeholder).
    pub fn cover_bytes(&self, key: &str, size: u32) -> Option<(String, Vec<u8>)> {
        let src = self.cover_source(key)?;
        covers::cached_thumb(&self.paths.covers_cache, key, &src, size).map(|b| ("image/jpeg".to_string(), b))
    }

    /// Pre-generate `size` thumbnails for every album cover (e.g. after a scan, on a background
    /// thread; report as `ScanPhase::Covers`). Uses at most 4 threads (huge scans need RAM).
    pub fn warm_covers(&self, size: u32, progress: impl Fn(ScanProgress) + Sync) -> Result<usize> {
        let keys: Vec<String> = self.snapshot()?.albums.iter().filter_map(|a| a.cover_key.clone()).collect();
        let total = keys.len() as u64;
        let done = AtomicU64::new(0);
        let pool = rayon::ThreadPoolBuilder::new().num_threads(4).build()?;
        let ok = pool.install(|| {
            keys.par_iter()
                .filter(|k| {
                    let r = self.cover_bytes(k, size).is_some();
                    let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                    progress(progress_of(ScanPhase::Covers, d, total, None));
                    r
                })
                .count()
        });
        progress(progress_of(ScanPhase::Done, total, total, None));
        Ok(ok)
    }

    /// Delete cached thumbnails whose album cover key is gone (art changed → new key, album
    /// removed) plus leftover temp files, so `covers/` does not grow forever.
    /// Returns `(files, bytes)` removed. Custom-cover masters (`covers/custom/`) are kept.
    ///
    /// Safety: only regular files *directly inside* the cover cache folder whose name has the
    /// shape this crate gives its thumbnails (`a<album id>-<8 hex>…-<bucket>.jpg`, or a temp file
    /// of one) are considered; links and sub-folders are never followed; every delete passes the
    /// `fs_write_guard`, so even a cache folder mis-configured to be the music folder loses nothing.
    pub fn prune_cover_cache(&self) -> Result<(usize, u64)> {
        let valid: HashSet<String> = {
            let c = self.reader();
            let mut st = c.prepare("SELECT cover_key FROM albums")?;
            let v = st.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
            v
        };
        let dir = &self.paths.covers_cache;
        let now = std::time::SystemTime::now();
        let (n, bytes) = fsguard::remove_files_in(dir, |name| match covers::cache_file_kind(name) {
            Some(covers::CacheFile::Thumb(base)) => !valid.contains(base),
            // a temp file may belong to a thumbnail being written right now: only old ones go
            Some(covers::CacheFile::Temp) => std::fs::metadata(dir.join(name))
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age.as_secs() > 600),
            None => false,
        });
        if n > 0 {
            log::info!("cover cache: removed {n} stale files ({} KB)", bytes / 1024);
        }
        Ok((n, bytes))
    }

    /// Reload the custom covers index (after files in `custom_covers/` changed).
    pub fn reload_custom_covers(&self) {
        *self.custom.write() = Arc::new(CustomCovers::load(&self.paths.custom_covers));
        // masters of the custom covers + thumbnails derived from them (regular files only, the
        // folders stay)
        fsguard::remove_files_in(&self.paths.covers_cache.join("custom"), |name| name.ends_with(".jpg") || name.contains(".tmp"));
        fsguard::remove_files_in(&self.paths.covers_cache, |name| name.contains("-c-") && covers::cache_file_kind(name).is_some());
        self.invalidate();
    }

    // ------------------------------------------------------------ playlists

    pub fn playlists(&self) -> Result<Vec<Playlist>> {
        playlists::list(&self.reader())
    }

    pub fn create_playlist(&self, name: &str, track_ids: &[TrackId]) -> Result<Playlist> {
        let mut c = self.writer();
        let tx = c.transaction()?;
        let p = playlists::create(&tx, name, track_ids, None)?;
        tx.commit()?;
        Ok(p)
    }

    pub fn rename_playlist(&self, id: &str, name: &str) -> Result<()> {
        playlists::rename(&self.writer(), id, name)
    }

    pub fn delete_playlist(&self, id: &str) -> Result<()> {
        let mut c = self.writer();
        let tx = c.transaction()?;
        playlists::delete(&tx, id)?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_playlist_tracks(&self, id: &str, track_ids: &[TrackId]) -> Result<()> {
        let mut c = self.writer();
        let tx = c.transaction()?;
        playlists::set_tracks(&tx, id, track_ids)?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_playlist_order(&self, ids: &[PlaylistId]) -> Result<()> {
        let mut c = self.writer();
        let tx = c.transaction()?;
        playlists::set_order(&tx, ids)?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_playlist_eq_preset(&self, id: &str, preset: Option<&str>) -> Result<()> {
        playlists::set_eq_preset(&self.writer(), id, preset)
    }

    /// Import `.m3u`/`.m3u8` files as new playlists (unknown files are indexed on the fly).
    pub fn import_playlist_files(&self, paths: &[PathBuf]) -> Result<Vec<Playlist>> {
        paths.iter().map(|p| self.import_m3u(p, None, None).map(|x| x.0)).collect()
    }

    /// Import one playlist file. `name`/`eq_preset` override what the file says.
    pub fn import_m3u(&self, path: &Path, name: Option<&str>, eq_preset: Option<&str>) -> Result<(Playlist, M3uImportStats)> {
        // A playlist is text: 100 000 entries are ≈ 15 MB. Anything that merely has the extension
        // (a renamed video dropped on the window) must not be slurped into memory.
        let size = std::fs::metadata(path)?.len();
        if size > playlists::MAX_PLAYLIST_FILE_BYTES {
            return Err(anyhow!("{}: not a playlist ({} MB)", path.display(), size >> 20));
        }
        let text = playlists::decode_playlist_bytes(&std::fs::read(path)?);
        let m = playlists::parse_m3u(&text, path.parent().unwrap_or(Path::new(".")));
        let mut stats = M3uImportStats { entries: m.entries.len(), ..Default::default() };
        // index files that exist but are unknown
        let mut unknown = Vec::new();
        for e in &m.entries {
            if self.ids_for_key(&path_key(&e.path.to_string_lossy()))?.is_empty() && e.path.is_file() {
                unknown.push(e.path.clone());
            }
        }
        stats.indexed = unknown.len();
        self.import_paths(&unknown)?;
        let mut ids = Vec::new();
        for e in &m.entries {
            let rows = self.ids_for_key(&path_key(&e.path.to_string_lossy()))?;
            if rows.is_empty() {
                stats.not_found.push(e.path.to_string_lossy().into_owned());
                continue;
            }
            stats.matched += 1;
            match e.cue_index {
                Some(ci) => ids.extend(rows.iter().filter(|r| r.1 == ci).map(|r| r.0)),
                None => match rows.iter().find(|r| r.1 == 0) {
                    Some(r) => ids.push(r.0),
                    None => ids.extend(rows.iter().filter(|r| r.1 > 0).map(|r| r.0)),
                },
            }
        }
        let name = name
            .map(|s| s.to_string())
            .or(m.name.clone())
            .unwrap_or_else(|| util::stem(path));
        let pl = {
            let mut c = self.writer();
            let tx = c.transaction()?;
            let p = playlists::create(&tx, &name, &ids, eq_preset)?;
            tx.commit()?;
            p
        };
        Ok((pl, stats))
    }

    /// Write a playlist (normal or auto) as `.m3u8`.
    ///
    /// The target is refused when it lies inside a library root (Riff never writes into the music
    /// folder) or carries an audio / image / cue extension; it is written to a temp file and
    /// renamed, so a failed export never truncates an existing file.
    pub fn export_playlist(&self, id: &str, path: &Path) -> Result<()> {
        let pl = playlists::get(&self.reader(), id)?.ok_or_else(|| anyhow!("playlist not found: {id}"))?;
        if pl.rule.as_deref().is_some_and(playlists::is_smart_rule) {
            // smart rules are evaluated only in the UI → it must pass the ids (tools.rs)
            return Err(anyhow!("smart playlist: export needs the resolved track ids (export_playlist_ids)"));
        }
        let (snap, idx) = self.cache()?;
        let ids = match pl.kind {
            riff_core::PlaylistKind::Normal => pl.track_ids.clone(),
            riff_core::PlaylistKind::Auto => playlists::auto_rule_ids(&snap, pl.rule.as_deref().unwrap_or("")),
        };
        let tracks: Vec<Track> = ids.iter().filter_map(|i| idx.get(i).map(|x| snap.tracks[*x].clone())).collect();
        self.write_m3u8(&pl.name, &tracks, path)
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod hardening_tests;
#[cfg(test)]
mod tests;
